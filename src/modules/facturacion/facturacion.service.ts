import {
    Injectable,
    InternalServerErrorException,
    NotFoundException,
    BadRequestException,
    ConflictException,
    Logger,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { SupabaseService } from '../../config/supabase.service';
import { CreateFacturaDto, FacturaDetalleDto } from './dto/factura.dto';
import { acotarPaginacionFacturas, clasificarBusquedaFactura } from './facturacion.consulta';
import { redondearDinero, subtotalDetalles } from './facturacion.dinero';
import { SriService } from '../sri/sri.service';
import { MensajeriaService } from '../mensajeria/mensajeria.service';
import { FacturaSRIDto, NotaCreditoSRIDto, ResultadoSri } from '../sri/sri.interface';
import { esXmlComprobanteFactura } from '../sri/sri.respuesta';
import { parsearRideDesdeXml } from './ride/ride.parser';
import { generarRidePdf } from './ride/ride.pdf';

/** Reconsulta periódica de facturas en PROCESANDO. */
const INTERVALO_CONSULTA_PROCESANDO_MS = 60_000;

@Injectable()
export class FacturacionService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(FacturacionService.name);
    private timerProcesando?: NodeJS.Timeout;
    private consultandoProcesando = false;

    constructor(
        private readonly supabaseService: SupabaseService,
        private readonly sriService: SriService,
        private readonly mensajeriaService: MensajeriaService,
    ) { }

    onModuleInit() {
        this.timerProcesando = setInterval(() => {
            void this.resolverFacturasProcesando();
        }, INTERVALO_CONSULTA_PROCESANDO_MS);
    }

    onModuleDestroy() {
        if (this.timerProcesando) clearInterval(this.timerProcesando);
    }

    async obtenerTodas(page?: number, limit?: number, search = '') {
        const { page: pagina, limit: tamano } = acotarPaginacionFacturas(page, limit);
        const from = (pagina - 1) * tamano;
        const to = from + tamano - 1;
        const supabase = this.supabaseService.getClient();

        let query = supabase
            .from('facturas')
            .select(
                '*, clientes!inner(nombres, apellidos, cedula_ruc), ordenes_pedido!facturas_orden_id_fkey(numero_orden)',
                { count: 'exact' },
            );

        const busqueda = clasificarBusquedaFactura(search);
        if (busqueda.tipo === 'cedula') {
            query = query.eq('clientes.cedula_ruc', busqueda.valor);
        } else if (busqueda.tipo === 'numero_factura') {
            // secuencial_local (entero) o numero_factura_sri (texto con ceros)
            query = query.or(
                `secuencial_local.eq.${busqueda.secuencial},numero_factura_sri.eq.${busqueda.valor},numero_factura_sri.eq.${busqueda.valor.padStart(9, '0')}`,
            );
        } else if (busqueda.tipo === 'cliente') {
            query = query.or(
                `nombres.ilike.%${busqueda.valor}%,apellidos.ilike.%${busqueda.valor}%,cedula_ruc.ilike.%${busqueda.valor}%`,
                { foreignTable: 'clientes' },
            );
        }

        const { data, count, error } = await query.order('fecha_emision', { ascending: false }).range(from, to);

        if (error) this.falloPersistencia(error, 'No se pudo listar las facturas.');

        return {
            data,
            meta: {
                total: count,
                page: pagina,
                limit: tamano,
                totalPages: Math.ceil((count || 0) / tamano),
            },
        };
    }

    async emitirFactura(dto: CreateFacturaDto) {
        const supabase = this.supabaseService.getClient();

        const { data: cliente, error: errCliente } = await supabase
            .from('clientes')
            .select('*')
            .eq('id', dto.cliente_id)
            .single();

        if (errCliente || !cliente) throw new NotFoundException('Cliente no encontrado.');

        const { lineas, ordenes } = await this.resolverOrdenes(dto);
        const subtotal = subtotalDetalles(lineas);
        const iva = 0;
        const total = subtotal;

        const { data: factura, error: errFactura } = await supabase
            .from('facturas')
            .insert([{
                cliente_id: dto.cliente_id,
                orden_id: ordenes[0]?.id ?? null,
                subtotal_factura: subtotal,
                iva_aplicado: iva,
                total_factura: total,
                metodo_pago: dto.metodo_pago || 'Efectivo',
                estado_sri: 'PROCESANDO'
            }])
            .select()
            .single();

        if (errFactura) throw new InternalServerErrorException('No se pudo registrar la factura.');

        const detallesInsert = lineas.map((d) => ({
            factura_id: factura.id,
            descripcion: d.descripcion,
            cantidad: d.cantidad,
            precio_unitario: redondearDinero(d.precio_unitario),
        }));
        const { error: errDetalles } = await supabase.from('factura_detalles').insert(detallesInsert);
        if (errDetalles) {
            await this.revertirCabecera(factura.id);
            throw new InternalServerErrorException('No se pudieron registrar los detalles de la factura.');
        }

        const vinculadas: string[] = [];
        try {
            for (const orden of ordenes) {
                const { data: ordenVinculada, error: errUpdateOrden } = await supabase
                    .from('ordenes_pedido')
                    .update({
                        factura_id: factura.id,
                        abono_antes_facturar: orden.abono,
                        saldo_antes_facturar: orden.saldo,
                        abono: orden.subtotal,
                    })
                    .eq('id', orden.id)
                    .is('factura_id', null)
                    .select('id')
                    .single();

                if (errUpdateOrden || !ordenVinculada) {
                    if (errUpdateOrden && errUpdateOrden.code !== 'PGRST116') {
                        throw new InternalServerErrorException('No se pudo vincular la factura a la orden.');
                    }
                    throw new ConflictException('Una de las órdenes ya tiene una factura emitida.');
                }
                vinculadas.push(orden.id);
            }
        } catch (error) {
            await this.desvincularOrdenes(vinculadas, ordenes);
            await this.revertirCabecera(factura.id);
            throw error;
        }

        const identificacion = cliente.cedula_ruc;
        const tipoIdentificacion = identificacion.length === 13 ? '04' : (identificacion.length === 10 ? '05' : '06');
        const secuencialFormateado = (factura.secuencial_local || 1).toString().padStart(9, '0');

        const sriDto: FacturaSRIDto = {
            secuencial: secuencialFormateado,
            cliente: {
                tipoIdentificacion,
                razonSocial: `${cliente.nombres} ${cliente.apellidos}`.trim(),
                identificacion: identificacion,
                direccion: cliente.direccion || 'Quito, Ecuador',
                email: cliente.correo || undefined,
            },
            subtotal,
            metodoPago: dto.metodo_pago || 'Efectivo',
            items: lineas.map((detalle, index) => ({
                codigoPrincipal: `P-${(index + 1).toString().padStart(3, '0')}`,
                descripcion: detalle.descripcion,
                cantidad: detalle.cantidad,
                precioUnitario: redondearDinero(detalle.precio_unitario),
                descuento: 0,
            })),
        };

        let resultadoSri;
        try {
            resultadoSri = await this.sriService.procesarFacturaElectronica(sriDto);
        } catch (sriError: any) {
            await this.marcarErrorConexion(
                factura.id,
                sriError.message || 'Error desconocido al firmar o transmitir.',
            );
            return { ...factura, sri: { exito: false, mensaje: 'Registrada localmente, falló conexión con SRI.' } };
        }

        try {
            await this.persistirResultadoSri(factura.id, secuencialFormateado, resultadoSri, {
                clienteId: cliente.id,
                ordenId: ordenes[0]?.id ?? null,
                nombreCliente: `${cliente.nombres} ${cliente.apellidos}`.trim(),
                correoCliente: cliente.correo ?? null,
                total,
            });
        } catch (persistError: any) {
            this.logger.error(
                `SRI respondió (${resultadoSri.estado}) pero no se pudo persistir factura ${factura.id}: ${persistError?.message || persistError}`,
            );
            return {
                ...factura,
                sri: {
                    ...resultadoSri,
                    mensaje: resultadoSri.mensaje
                        || 'El SRI respondió, pero no se pudo guardar el resultado en la base.',
                },
            };
        }

        return { ...factura, sri: resultadoSri };
    }

    async obtenerPorId(id: string) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('facturas')
            .select(`
                *,
                clientes (*),
                ordenes_pedido!facturas_orden_id_fkey (*),
                factura_detalles (*)
            `)
            .eq('id', id)
            .single();

        if (error && error.code !== 'PGRST116') {
            this.falloPersistencia(error, 'No se pudo consultar la factura.');
        }
        if (error || !data) {
            throw new NotFoundException('Factura no encontrada.');
        }

        const { data: ordenes } = await supabase
            .from('ordenes_pedido')
            .select('id, numero_orden, subtotal, abono, saldo, estado')
            .eq('factura_id', id);

        return { ...data, ordenes: ordenes ?? [] };
    }

    async generarRide(id: string): Promise<{ buffer: Buffer; filename: string }> {
        const supabase = this.supabaseService.getClient();
        const { data: factura, error } = await supabase
            .from('facturas')
            .select('id, estado_sri, xml_url, clave_acceso_sri, numero_factura_sri, secuencial_local')
            .eq('id', id)
            .single();

        if (error && error.code !== 'PGRST116') {
            this.falloPersistencia(error, 'No se pudo consultar la factura.');
        }
        if (error || !factura) {
            throw new NotFoundException('Factura no encontrada.');
        }
        if (factura.estado_sri !== 'AUTORIZADO') {
            throw new ConflictException('El RIDE solo se genera para comprobantes autorizados por el SRI.');
        }
        if (!esXmlComprobanteFactura(factura.xml_url)) {
            throw new BadRequestException('La factura autorizada no tiene un XML de comprobante guardado.');
        }

        try {
            const ride = await parsearRideDesdeXml(factura.xml_url);
            if (!ride.claveAcceso && factura.clave_acceso_sri) {
                ride.claveAcceso = factura.clave_acceso_sri;
            }
            const buffer = await generarRidePdf(ride);
            const secuencial = ride.secuencial
                || factura.numero_factura_sri
                || String(factura.secuencial_local || '1').padStart(9, '0');
            return {
                buffer,
                filename: `RIDE-${ride.estab || '001'}-${ride.ptoEmi || '001'}-${secuencial}.pdf`,
            };
        } catch (error: any) {
            this.logger.error(`No se pudo generar el RIDE de ${id}: ${error.message}`);
            throw new InternalServerErrorException('No se pudo generar el RIDE a partir del XML autorizado.');
        }
    }

    async reenviarCorreoFactura(id: string) {
        const factura = await this.obtenerPorId(id);
        if (factura.estado_sri !== 'AUTORIZADO') {
            throw new ConflictException('Solo se pueden enviar por correo facturas autorizadas por el SRI.');
        }
        if (!esXmlComprobanteFactura(factura.xml_url)) {
            throw new BadRequestException('La factura autorizada no tiene un XML de comprobante guardado.');
        }

        const cliente = Array.isArray(factura.clientes) ? factura.clientes[0] : factura.clientes;
        const correo = cliente?.correo?.trim();
        if (!correo) {
            throw new BadRequestException('El cliente no tiene un correo electrónico registrado.');
        }

        const xml = factura.xml_url as string;
        const ride = await parsearRideDesdeXml(xml);
        if (!ride.claveAcceso && factura.clave_acceso_sri) {
            ride.claveAcceso = factura.clave_acceso_sri;
        }
        const ridePdfBuffer = await generarRidePdf(ride);
        const estab = ride.estab || '001';
        const ptoEmi = ride.ptoEmi || '001';
        const secuencial = ride.secuencial
            || factura.numero_factura_sri
            || String(factura.secuencial_local || '1').padStart(9, '0');
        const numeroComprobante = ride.numeroComprobante || `${estab}-${ptoEmi}-${secuencial}`;
        const baseNombre = `${estab}-${ptoEmi}-${secuencial}`;

        const resultado = await this.mensajeriaService.enviarCorreoFactura({
            facturaId: factura.id,
            ordenId: factura.orden_id ?? null,
            clienteId: factura.cliente_id ?? null,
            correoCliente: correo,
            nombreCliente: `${cliente?.nombres ?? ''} ${cliente?.apellidos ?? ''}`.trim() || ride.razonSocialComprador || 'cliente',
            numeroComprobante,
            claveAcceso: ride.claveAcceso || factura.clave_acceso_sri || '',
            fechaEmision: ride.fechaEmision || '',
            total: Number(ride.importeTotal || factura.total_factura || factura.subtotal_factura || 0),
            ridePdfBuffer,
            rideFilename: `RIDE-${baseNombre}.pdf`,
            xmlAutorizado: xml,
            xmlFilename: `FACTURA-${baseNombre}.xml`,
        });

        return {
            mensaje: resultado.enviado
                ? 'Correo de la factura enviado correctamente.'
                : (resultado.error || 'No se pudo enviar el correo de la factura.'),
            ...resultado,
        };
    }

    async anularFactura(id: string) {
        const supabase = this.supabaseService.getClient();

        const { data: factura, error: errorBusqueda } = await supabase
            .from('facturas')
            .select('id, estado_sri')
            .eq('id', id)
            .single();

        if (errorBusqueda && errorBusqueda.code !== 'PGRST116') {
            this.falloPersistencia(errorBusqueda, 'No se pudo consultar la factura.');
        }
        if (errorBusqueda || !factura) {
            throw new NotFoundException('Factura no encontrada.');
        }
        if (factura.estado_sri === 'AUTORIZADO') {
            throw new ConflictException('No se puede anular un comprobante autorizado por el SRI.');
        }
        if (factura.estado_sri === 'ANULADA') {
            throw new ConflictException('Esta factura ya se encuentra anulada.');
        }

        const { error } = await supabase.from('facturas').update({ estado_sri: 'ANULADA' }).eq('id', id);
        if (error) this.falloPersistencia(error, 'No se pudo anular la factura.');

        await this.restaurarOrdenesDeFactura(id);

        return { mensaje: 'Factura anulada. Las órdenes asociadas recuperaron su saldo pendiente.' };
    }

    async obtenerNotasCredito(facturaId: string) {
        const supabase = this.supabaseService.getClient();
        const { data, error } = await supabase
            .from('notas_credito')
            .select('*')
            .eq('factura_id', facturaId)
            .order('fecha_emision', { ascending: false });

        if (error) this.falloPersistencia(error, 'No se pudieron consultar las notas de crédito.');
        return { data: data ?? [] };
    }

    async emitirNotaCredito(facturaId: string, motivoRaw?: string) {
        const supabase = this.supabaseService.getClient();
        const factura = await this.obtenerPorId(facturaId);

        if (factura.estado_sri !== 'AUTORIZADO') {
            throw new ConflictException(
                'Solo se puede emitir nota de crédito para facturas autorizadas por el SRI. Si no está autorizada, anúlala directamente.',
            );
        }

        const { data: existentes, error: errExistentes } = await supabase
            .from('notas_credito')
            .select('id, estado_sri')
            .eq('factura_id', facturaId)
            .in('estado_sri', ['AUTORIZADO', 'PROCESANDO'])
            .limit(1);

        if (errExistentes) {
            this.falloPersistencia(errExistentes, 'No se pudo verificar si ya existe una nota de crédito.');
        }
        if ((existentes ?? []).length > 0) {
            throw new ConflictException('Esta factura ya tiene una nota de crédito autorizada o en proceso.');
        }

        const cliente = Array.isArray(factura.clientes) ? factura.clientes[0] : factura.clientes;
        if (!cliente) {
            throw new NotFoundException('No se encontraron los datos del cliente de la factura.');
        }

        const detalles = (factura.factura_detalles ?? []) as Array<{
            descripcion: string;
            cantidad: number;
            precio_unitario: number;
        }>;
        if (detalles.length === 0) {
            throw new BadRequestException('La factura no tiene detalles para generar la nota de crédito.');
        }

        const motivo = (motivoRaw || 'Anulación de factura').trim().slice(0, 300);
        const subtotal = redondearDinero(Number(factura.subtotal_factura ?? factura.total_factura ?? 0));
        const total = redondearDinero(Number(factura.total_factura ?? subtotal));

        const { data: nc, error: errNc } = await supabase
            .from('notas_credito')
            .insert([{
                factura_id: factura.id,
                cliente_id: factura.cliente_id,
                motivo,
                subtotal,
                total,
                estado_sri: 'PROCESANDO',
            }])
            .select()
            .single();

        if (errNc || !nc) {
            this.falloPersistencia(errNc ?? { message: 'Sin respuesta al insertar nota de crédito.' }, 'No se pudo registrar la nota de crédito.');
        }

        const secuencialNc = String(nc.secuencial_local || 1).padStart(9, '0');
        const secuencialFactura = String(factura.numero_factura_sri || factura.secuencial_local || 1).padStart(9, '0');
        const numDocModificado = `001-001-${secuencialFactura}`;
        const fechaEmisionDocSustento = this.formatearFechaSri(factura.fecha_emision);

        const identificacion = String(cliente.cedula_ruc || '').trim();
        const tipoIdentificacion = identificacion.length === 13 ? '04' : (identificacion.length === 10 ? '05' : '06');

        const ncDto: NotaCreditoSRIDto = {
            secuencial: secuencialNc,
            cliente: {
                tipoIdentificacion,
                razonSocial: `${cliente.nombres ?? ''} ${cliente.apellidos ?? ''}`.trim(),
                identificacion,
                direccion: cliente.direccion || 'Quito, Ecuador',
                email: cliente.correo || undefined,
            },
            subtotal,
            numDocModificado,
            fechaEmisionDocSustento,
            motivo,
            items: detalles.map((d, index) => ({
                codigoPrincipal: `P-${(index + 1).toString().padStart(3, '0')}`,
                descripcion: d.descripcion,
                cantidad: Number(d.cantidad),
                precioUnitario: redondearDinero(Number(d.precio_unitario)),
                descuento: 0,
            })),
        };

        let resultadoSri: ResultadoSri;
        try {
            resultadoSri = await this.sriService.procesarNotaCreditoElectronica(ncDto);
        } catch (sriError: any) {
            await supabase.from('notas_credito').update({
                estado_sri: 'ERROR_CONEXION',
                mensaje_sri: sriError?.message || 'Error desconocido al firmar o transmitir la nota de crédito.',
            }).eq('id', nc.id);
            return {
                mensaje: 'Nota de crédito registrada localmente, falló la conexión con el SRI.',
                nota_credito: { ...nc, estado_sri: 'ERROR_CONEXION' },
                sri: { exito: false, estado: 'ERROR_CONEXION' },
            };
        }

        const estadoLocal =
            resultadoSri.estado === 'AUTORIZADO' ? 'AUTORIZADO'
                : resultadoSri.estado === 'PENDIENTE' ? 'PROCESANDO'
                    : resultadoSri.estado === 'ERROR_CONEXION' ? 'ERROR_CONEXION'
                        : 'RECHAZADO';

        const { data: ncActualizada, error: errUpNc } = await supabase
            .from('notas_credito')
            .update({
                estado_sri: estadoLocal,
                numero_nota_credito_sri: secuencialNc,
                clave_acceso_sri: resultadoSri.claveAcceso,
                xml_url: resultadoSri.xmlAutorizado ?? resultadoSri.xmlFirmado,
                mensaje_sri: resultadoSri.mensaje
                    ?? (resultadoSri.exito ? 'Autorizado' : 'Rechazado por validaciones del SRI.'),
            })
            .eq('id', nc.id)
            .select()
            .single();

        if (errUpNc) {
            this.logger.error(`SRI respondió para nota de crédito ${nc.id} pero no se pudo actualizar: ${errUpNc.message}`);
        }

        if (estadoLocal === 'AUTORIZADO') {
            const { error: errAnular } = await supabase
                .from('facturas')
                .update({ estado_sri: 'ANULADA' })
                .eq('id', factura.id);
            if (errAnular) {
                this.falloPersistencia(errAnular, 'La nota de crédito se autorizó, pero no se pudo marcar la factura como anulada.');
            }
            await this.restaurarOrdenesDeFactura(factura.id);
        }

        return {
            mensaje: estadoLocal === 'AUTORIZADO'
                ? 'Nota de crédito autorizada por el SRI. Factura anulada y órdenes restauradas.'
                : (resultadoSri.mensaje || 'Nota de crédito procesada, pendiente o rechazada por el SRI.'),
            nota_credito: ncActualizada ?? { ...nc, estado_sri: estadoLocal },
            sri: resultadoSri,
        };
    }

    private formatearFechaSri(valor?: string | null): string {
        if (valor) {
            const d = new Date(valor);
            if (!Number.isNaN(d.getTime())) {
                const partes = new Intl.DateTimeFormat('en-GB', {
                    timeZone: 'America/Guayaquil',
                    day: '2-digit',
                    month: '2-digit',
                    year: 'numeric',
                }).format(d);
                return partes;
            }
        }
        return new Intl.DateTimeFormat('en-GB', {
            timeZone: 'America/Guayaquil',
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
        }).format(new Date());
    }

    private async restaurarOrdenesDeFactura(facturaId: string) {
        const supabase = this.supabaseService.getClient();
        const { data: ordenesAfectadas, error: errorOrdenes } = await supabase
            .from('ordenes_pedido')
            .select('id, abono_antes_facturar')
            .eq('factura_id', facturaId);

        if (errorOrdenes) this.falloPersistencia(errorOrdenes, 'No se pudieron restaurar las órdenes de la factura.');

        for (const ord of ordenesAfectadas ?? []) {
            const restauracion: {
                factura_id: null;
                abono?: number;
                abono_antes_facturar: null;
                saldo_antes_facturar: null;
            } = {
                factura_id: null,
                abono_antes_facturar: null,
                saldo_antes_facturar: null,
            };
            if (ord.abono_antes_facturar != null) {
                restauracion.abono = Number(ord.abono_antes_facturar);
            }
            const { error: errorRestaurar } = await supabase
                .from('ordenes_pedido')
                .update(restauracion)
                .eq('id', ord.id);

            if (errorRestaurar) {
                this.falloPersistencia(errorRestaurar, 'No se pudo devolver la orden a su saldo anterior.');
            }
        }
    }

    async reintentarSri(id: string) {
        const supabase = this.supabaseService.getClient();
        const factura = await this.obtenerPorId(id);

        if (factura.estado_sri === 'AUTORIZADO') {
            throw new BadRequestException('La factura ya está autorizada, no se puede reintentar.');
        }

        const secuencialFormateado = (factura.secuencial_local || 1).toString().padStart(9, '0');
        const xmlGuardado = typeof factura.xml_url === 'string' ? factura.xml_url : undefined;
        const claveGuardada = typeof factura.clave_acceso_sri === 'string' ? factura.clave_acceso_sri.trim() : '';
        const xmlFirmado = esXmlComprobanteFactura(xmlGuardado) ? xmlGuardado : undefined;

        // Ya en PROCESANDO con clave: solo consultar autorización (no retransmitir).
        if (claveGuardada && factura.estado_sri === 'PROCESANDO') {
            try {
                const resultadoSri = await this.sriService.consultarAutorizacion({
                    claveAcceso: claveGuardada,
                    xmlFirmado,
                });
                await this.persistirResultadoSri(factura.id, secuencialFormateado, resultadoSri, {
                    clienteId: factura.cliente_id,
                    ordenId: factura.orden_id ?? null,
                    nombreCliente: `${factura.clientes?.nombres ?? ''} ${factura.clientes?.apellidos ?? ''}`.trim(),
                    correoCliente: factura.clientes?.correo ?? null,
                    total: Number(factura.total_factura ?? factura.subtotal_factura ?? 0),
                });
                return { mensaje: 'Consulta de autorización finalizada', sri: resultadoSri };
            } catch (sriError: any) {
                await supabase.from('facturas').update({
                    estado_sri: 'ERROR_CONEXION',
                    mensaje_sri: sriError.message || 'Fallo de conexión.',
                }).eq('id', factura.id);
                return { mensaje: 'El SRI sigue sin responder.', sri: { exito: false } };
            }
        }

        const identificacion = factura.clientes.cedula_ruc;
        const tipoIdentificacion = identificacion.length === 13 ? '04' : (identificacion.length === 10 ? '05' : '06');

        const sriDto: FacturaSRIDto = {
            secuencial: secuencialFormateado,
            cliente: {
                tipoIdentificacion,
                razonSocial: `${factura.clientes.nombres} ${factura.clientes.apellidos}`.trim(),
                identificacion,
                direccion: factura.clientes.direccion || 'Quito, Ecuador',
                email: factura.clientes.correo || undefined,
            },
            subtotal: factura.subtotal_factura,
            metodoPago: factura.metodo_pago || 'Efectivo',
            claveAcceso: claveGuardada || undefined,
            xmlFirmado,
            items: factura.factura_detalles.map((detalle: { descripcion: string; cantidad: number; precio_unitario: number }, index: number) => ({
                codigoPrincipal: `P-${(index + 1).toString().padStart(3, '0')}`,
                descripcion: detalle.descripcion,
                cantidad: detalle.cantidad,
                precioUnitario: detalle.precio_unitario,
                descuento: 0,
            })),
        };

        try {
            const resultadoSri = await this.sriService.procesarFacturaElectronica(sriDto);
            await this.persistirResultadoSri(factura.id, secuencialFormateado, resultadoSri, {
                clienteId: factura.cliente_id,
                ordenId: factura.orden_id ?? null,
                nombreCliente: `${factura.clientes?.nombres ?? ''} ${factura.clientes?.apellidos ?? ''}`.trim(),
                correoCliente: factura.clientes?.correo ?? null,
                total: Number(factura.total_factura ?? factura.subtotal_factura ?? 0),
            });
            return { mensaje: 'Reintento finalizado', sri: resultadoSri };
        } catch (sriError: any) {
            await supabase.from('facturas').update({
                estado_sri: 'ERROR_CONEXION',
                mensaje_sri: sriError.message || 'Fallo de conexión.',
            }).eq('id', factura.id);
            return { mensaje: 'El SRI sigue sin responder.', sri: { exito: false } };
        }
    }

    /** Job: vuelve a consultar al SRI las facturas atascadas en PROCESANDO. */
    async resolverFacturasProcesando() {
        if (this.consultandoProcesando) return { revisadas: 0, actualizadas: 0 };
        this.consultandoProcesando = true;

        try {
            const supabase = this.supabaseService.getClient();
            const { data, error } = await supabase
                .from('facturas')
                .select('id, secuencial_local, clave_acceso_sri, xml_url, estado_sri')
                .eq('estado_sri', 'PROCESANDO')
                .not('clave_acceso_sri', 'is', null)
                .limit(20);

            if (error) {
                this.logger.warn(`No se pudieron listar facturas PROCESANDO: ${error.message}`);
                return { revisadas: 0, actualizadas: 0 };
            }

            const pendientes = (data ?? []).filter((f) => String(f.clave_acceso_sri || '').trim());
            let actualizadas = 0;

            for (const factura of pendientes) {
                try {
                    const secuencialFormateado = (factura.secuencial_local || 1).toString().padStart(9, '0');
                    const xmlGuardado = typeof factura.xml_url === 'string' ? factura.xml_url : undefined;
                    const resultado = await this.sriService.consultarAutorizacion({
                        claveAcceso: String(factura.clave_acceso_sri),
                        xmlFirmado: esXmlComprobanteFactura(xmlGuardado) ? xmlGuardado : undefined,
                    });

                    if (resultado.estado === 'PENDIENTE') continue;

                    await this.persistirResultadoSri(factura.id, secuencialFormateado, resultado);
                    actualizadas += 1;
                } catch (err: any) {
                    this.logger.warn(`Consulta SRI falló para factura ${factura.id}: ${err?.message || err}`);
                }
            }

            if (pendientes.length > 0) {
                this.logger.log(`SRI pendientes: revisadas=${pendientes.length} actualizadas=${actualizadas}`);
            }

            return { revisadas: pendientes.length, actualizadas };
        } finally {
            this.consultandoProcesando = false;
        }
    }

    private async persistirResultadoSri(
        facturaId: string,
        secuencialFormateado: string,
        resultado: ResultadoSri,
        contextoCorreo?: {
            clienteId?: string | null;
            ordenId?: string | null;
            nombreCliente: string;
            correoCliente?: string | null;
            total: number;
        },
    ) {
        const estadoLocal =
            resultado.estado === 'AUTORIZADO' ? 'AUTORIZADO'
                : resultado.estado === 'PENDIENTE' ? 'PROCESANDO'
                    : resultado.estado === 'ERROR_CONEXION' ? 'ERROR_CONEXION'
                        : 'RECHAZADO';

        const { error } = await this.supabaseService.getClient().from('facturas').update({
            estado_sri: estadoLocal,
            numero_factura_sri: secuencialFormateado,
            clave_acceso_sri: resultado.claveAcceso,
            // Autorizado: comprobante. Si no: XML firmado para reutilizar clave/firma.
            xml_url: resultado.xmlAutorizado ?? resultado.xmlFirmado,
            mensaje_sri: resultado.mensaje
                ?? (resultado.exito ? 'Autorizado' : 'Rechazado por validaciones del SRI.'),
        }).eq('id', facturaId);

        if (error) this.falloPersistencia(error, 'No se pudo guardar el resultado del SRI.');

        if (estadoLocal === 'AUTORIZADO') {
            await this.notificarFacturaAutorizada(facturaId, secuencialFormateado, resultado, contextoCorreo);
        }
    }

    private async notificarFacturaAutorizada(
        facturaId: string,
        secuencialFormateado: string,
        resultado: ResultadoSri,
        contexto?: {
            clienteId?: string | null;
            ordenId?: string | null;
            nombreCliente: string;
            correoCliente?: string | null;
            total: number;
        },
    ) {
        try {
            const xml = resultado.xmlAutorizado ?? resultado.xmlFirmado;
            if (!esXmlComprobanteFactura(xml)) return;

            let datos = contexto;
            if (!datos) {
                const factura = await this.obtenerPorId(facturaId);
                const cliente = Array.isArray(factura.clientes) ? factura.clientes[0] : factura.clientes;
                datos = {
                    clienteId: factura.cliente_id ?? null,
                    ordenId: factura.orden_id ?? null,
                    nombreCliente: `${cliente?.nombres ?? ''} ${cliente?.apellidos ?? ''}`.trim(),
                    correoCliente: cliente?.correo ?? null,
                    total: Number(factura.total_factura ?? factura.subtotal_factura ?? 0),
                };
            }

            const ride = await parsearRideDesdeXml(xml!);
            if (!ride.claveAcceso && resultado.claveAcceso) {
                ride.claveAcceso = resultado.claveAcceso;
            }
            const ridePdfBuffer = await generarRidePdf(ride);
            const estab = ride.estab || '001';
            const ptoEmi = ride.ptoEmi || '001';
            const secuencial = ride.secuencial || secuencialFormateado;
            const numeroComprobante = ride.numeroComprobante || `${estab}-${ptoEmi}-${secuencial}`;
            const baseNombre = `${estab}-${ptoEmi}-${secuencial}`;

            await this.mensajeriaService.enviarCorreoFactura({
                facturaId,
                ordenId: datos.ordenId ?? null,
                clienteId: datos.clienteId ?? null,
                correoCliente: datos.correoCliente ?? null,
                nombreCliente: datos.nombreCliente || ride.razonSocialComprador || 'cliente',
                numeroComprobante,
                claveAcceso: ride.claveAcceso || resultado.claveAcceso || '',
                fechaEmision: ride.fechaEmision || '',
                total: Number(ride.importeTotal || datos.total || 0),
                ridePdfBuffer,
                rideFilename: `RIDE-${baseNombre}.pdf`,
                xmlAutorizado: xml,
                xmlFilename: `FACTURA-${baseNombre}.xml`,
            });
        } catch (err) {
            this.logger.warn(
                `Envío de correo falló para factura ${facturaId} (no se revierte la autorización): ${err instanceof Error ? err.message : err}`,
            );
        }
    }

    private async marcarErrorConexion(facturaId: string, mensaje: string) {
        const { error } = await this.supabaseService.getClient().from('facturas').update({
            estado_sri: 'ERROR_CONEXION',
            mensaje_sri: mensaje,
        }).eq('id', facturaId);

        if (error) {
            // Si aún no existe mensaje_sri, al menos deja el estado.
            this.logger.error(`No se pudo marcar ERROR_CONEXION [${error.code}] ${error.message}`);
            await this.supabaseService.getClient().from('facturas').update({
                estado_sri: 'ERROR_CONEXION',
            }).eq('id', facturaId);
        }
    }

    private idsOrdenes(dto: CreateFacturaDto): string[] {
        const ids = [...(dto.orden_ids ?? [])];
        if (dto.orden_id && !ids.includes(dto.orden_id)) {
            ids.unshift(dto.orden_id);
        }
        return [...new Set(ids)];
    }

    private async resolverOrdenes(dto: CreateFacturaDto): Promise<{
        lineas: FacturaDetalleDto[];
        ordenes: Array<{ id: string; subtotal: number; abono: number; saldo: number }>;
    }> {
        const ids = this.idsOrdenes(dto);
        if (ids.length === 0) {
            return { lineas: dto.detalles ?? [], ordenes: [] };
        }

        const { data, error } = await this.supabaseService.getClient()
            .from('ordenes_pedido')
            .select('id, cliente_id, factura_id, abono, saldo, subtotal, orden_detalles(tipo_item, estado, descripcion, cantidad, precio_unitario)')
            .in('id', ids);

        if (error) {
            throw new InternalServerErrorException('No se pudieron consultar las órdenes.');
        }

        const encontradas = data ?? [];
        const lineas: FacturaDetalleDto[] = [];
        const ordenes: Array<{ id: string; subtotal: number; abono: number; saldo: number }> = [];

        for (const id of ids) {
            const orden = encontradas.find((item) => item.id === id);
            if (!orden) {
                throw new NotFoundException('Una de las órdenes de pedido no existe.');
            }

            const detallesOrden = (orden.orden_detalles ?? []) as Array<{
                tipo_item?: string;
                estado?: string;
                descripcion: string;
                cantidad: number;
                precio_unitario: number;
            }>;

            if (detallesOrden.length > 0 && detallesOrden.every((item) => item.estado === 'Anulada')) {
                throw new BadRequestException('No se puede facturar una orden anulada.');
            }
            if (orden.factura_id) {
                throw new ConflictException('Una de las órdenes ya tiene una factura emitida.');
            }
            if (orden.cliente_id !== dto.cliente_id) {
                throw new BadRequestException('Una de las órdenes no pertenece al cliente indicado.');
            }

            // Incluye todos los tipos facturables (Confección, Uniformes, Arreglos y Venta).
            // Solo se excluyen líneas Anulada.
            const lineasOrden = detallesOrden
                .filter((item) => item.estado !== 'Anulada')
                .map((item) => ({
                    descripcion: item.descripcion,
                    cantidad: Number(item.cantidad),
                    precio_unitario: redondearDinero(Number(item.precio_unitario)),
                }));

            if (lineasOrden.length === 0) {
                throw new BadRequestException('Una de las órdenes no tiene detalles para facturar.');
            }

            lineas.push(...lineasOrden);
            ordenes.push({
                id: orden.id,
                subtotal: redondearDinero(Number(orden.subtotal)),
                abono: redondearDinero(Number(orden.abono)),
                saldo: redondearDinero(Number(orden.saldo)),
            });
        }

        const detallesExtra = (dto.detalles ?? []).map((item) => ({
            descripcion: item.descripcion,
            cantidad: Number(item.cantidad),
            precio_unitario: redondearDinero(Number(item.precio_unitario)),
        }));
        lineas.push(...detallesExtra);

        if (lineas.length > 50) {
            throw new BadRequestException('La factura no puede tener más de 50 ítems.');
        }

        return { lineas, ordenes };
    }

    private async desvincularOrdenes(
        vinculadas: string[],
        ordenes: Array<{ id: string; abono: number }>,
    ) {
        const supabase = this.supabaseService.getClient();
        for (const id of vinculadas) {
            const original = ordenes.find((orden) => orden.id === id);
            const { error } = await supabase.from('ordenes_pedido').update({
                factura_id: null,
                abono: original?.abono,
                abono_antes_facturar: null,
                saldo_antes_facturar: null,
            }).eq('id', id);
            if (error) {
                this.logger.error(`No se pudo desvincular la orden ${id} [${error.code}] ${error.message}`);
            }
        }
    }

    private async revertirCabecera(facturaId: string) {
        const { error } = await this.supabaseService.getClient()
            .from('facturas')
            .delete()
            .eq('id', facturaId);
        if (error) {
            this.logger.error(`No se pudo revertir la cabecera ${facturaId} [${error.code}] ${error.message}`);
        }
    }

    private falloPersistencia(error: { code?: string; message?: string }, mensaje: string): never {
        this.logger.error(`${mensaje} [${error.code ?? 'sin-codigo'}] ${error.message ?? ''}`);
        throw new InternalServerErrorException(mensaje);
    }
}