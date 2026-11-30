import { BadRequestException, ConflictException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SupabaseService } from '../../config/supabase.service';
import { MensajeriaService } from '../mensajeria/mensajeria.service';
import { SriService } from '../sri/sri.service';
import { FacturacionService } from './facturacion.service';

type ResultadoConsulta = {
    data?: unknown;
    count?: number | null;
    error?: { code?: string; message?: string } | null;
};

function consultaSupabase(...resultados: ResultadoConsulta[]) {
    const cola = [...resultados];
    const consulta: any = {};
    for (const metodo of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'is', 'or', 'order', 'range', 'limit', 'single']) {
        consulta[metodo] = jest.fn().mockReturnValue(consulta);
    }
    consulta.then = (
        resolve: (value: ResultadoConsulta) => unknown,
        reject?: (reason: unknown) => unknown,
    ) => {
        const resultado = cola.length > 0 ? cola.shift()! : { data: null, error: null };
        return Promise.resolve(resultado).then(resolve, reject);
    };
    return consulta;
}

const CLIENTE_ID = '11111111-1111-4111-8111-111111111111';
const OTRO_CLIENTE = '22222222-2222-4222-8222-222222222222';
const ORDEN_ID = '33333333-3333-4333-8333-333333333333';
const OTRA_ORDEN = '55555555-5555-4555-8555-555555555555';
const FACTURA_ID = '44444444-4444-4444-8444-444444444444';

const cliente = {
    id: CLIENTE_ID,
    nombres: 'Juan',
    apellidos: 'Pérez',
    cedula_ruc: '1710034065',
    direccion: 'Quito',
};

const detalleOrden = {
    tipo_item: 'Confección a Medida',
    estado: 'Pendiente',
    descripcion: 'Traje de lino',
    cantidad: 1,
    precio_unitario: 200,
};

describe('FacturacionService', () => {
    let service: FacturacionService;
    let from: jest.Mock;
    const resultadoSriOk = {
        exito: true,
        estado: 'AUTORIZADO' as const,
        claveAcceso: '1'.repeat(49),
        xmlFirmado: '<factura id="comprobante">firmada</factura>',
        xmlAutorizado: '<factura id="comprobante">autorizada</factura>',
        mensaje: 'Autorizado',
    };
    const sriService = {
        procesarFacturaElectronica: jest.fn().mockResolvedValue(resultadoSriOk),
        procesarNotaCreditoElectronica: jest.fn().mockResolvedValue(resultadoSriOk),
        consultarAutorizacion: jest.fn().mockResolvedValue(resultadoSriOk),
    };
    const mensajeriaService = {
        enviarCorreoFactura: jest.fn().mockResolvedValue({ enviado: true, motivo: 'ok' }),
    };

    beforeEach(async () => {
        from = jest.fn();
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                FacturacionService,
                { provide: SupabaseService, useValue: { getClient: () => ({ from }) } },
                { provide: SriService, useValue: sriService },
                { provide: MensajeriaService, useValue: mensajeriaService },
            ],
        }).compile();

        service = module.get(FacturacionService);
        jest.clearAllMocks();
        sriService.procesarFacturaElectronica.mockResolvedValue(resultadoSriOk);
        sriService.procesarNotaCreditoElectronica.mockResolvedValue(resultadoSriOk);
        sriService.consultarAutorizacion.mockResolvedValue(resultadoSriOk);
        mensajeriaService.enviarCorreoFactura.mockResolvedValue({ enviado: true, motivo: 'ok' });
    });

    it('debe construirse con el mock de Supabase', () => {
        expect(service).toBeDefined();
    });

    it('responde 400 si la orden no es del cliente indicado', async () => {
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return consultaSupabase({ data: cliente, error: null });
            return consultaSupabase({
                data: [{
                    id: ORDEN_ID,
                    cliente_id: OTRO_CLIENTE,
                    estado: 'Pendiente',
                    factura_id: null,
                    abono: 50,
                    saldo: 150,
                    subtotal: 200,
                    orden_detalles: [detalleOrden],
                }],
                error: null,
            });
        });

        await expect(service.emitirFactura({
            cliente_id: CLIENTE_ID,
            orden_id: ORDEN_ID,
        })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('toma los ítems de la orden y cancela su saldo', async () => {
        const clientes = consultaSupabase({ data: cliente, error: null });
        const ordenes = consultaSupabase(
            {
                data: [{
                    id: ORDEN_ID,
                    cliente_id: CLIENTE_ID,
                    estado: 'Pendiente',
                    factura_id: null,
                    abono: 50,
                    saldo: 150,
                    subtotal: 200,
                    orden_detalles: [detalleOrden],
                }],
                error: null,
            },
            { data: { id: ORDEN_ID }, error: null },
        );
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 8 }, error: null },
            { data: null, error: null },
        );
        const detalles = consultaSupabase({ data: null, error: null });
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return clientes;
            if (tabla === 'ordenes_pedido') return ordenes;
            if (tabla === 'factura_detalles') return detalles;
            return facturas;
        });

        await service.emitirFactura({
            cliente_id: CLIENTE_ID,
            orden_id: ORDEN_ID,
        });

        expect(detalles.insert).toHaveBeenCalledWith([expect.objectContaining({
            descripcion: 'Traje de lino',
            precio_unitario: 200,
        })]);
        expect(ordenes.update).toHaveBeenCalledWith({
            factura_id: FACTURA_ID,
            abono_antes_facturar: 50,
            saldo_antes_facturar: 150,
            abono: 200,
        });
        expect(sriService.procesarFacturaElectronica).toHaveBeenCalledWith(expect.objectContaining({
            subtotal: 200,
            items: [expect.objectContaining({ descripcion: 'Traje de lino' })],
        }));
    });

    it('incluye líneas de tipo Venta al facturar y omite Anulada', async () => {
        const clientes = consultaSupabase({ data: cliente, error: null });
        const ordenes = consultaSupabase(
            {
                data: [{
                    id: ORDEN_ID,
                    cliente_id: CLIENTE_ID,
                    factura_id: null,
                    abono: 0,
                    saldo: 90,
                    subtotal: 90,
                    orden_detalles: [
                        {
                            tipo_item: 'Venta',
                            estado: 'Pendiente',
                            descripcion: 'Corbata',
                            cantidad: 1,
                            precio_unitario: 30,
                        },
                        {
                            tipo_item: 'Arreglos',
                            estado: 'Anulada',
                            descripcion: 'Basta',
                            cantidad: 1,
                            precio_unitario: 15,
                        },
                        {
                            tipo_item: 'Uniformes',
                            estado: 'Terminado',
                            descripcion: 'Camisa uniforme',
                            cantidad: 1,
                            precio_unitario: 60,
                        },
                    ],
                }],
                error: null,
            },
            { data: { id: ORDEN_ID }, error: null },
        );
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 8 }, error: null },
            { data: null, error: null },
        );
        const detalles = consultaSupabase({ data: null, error: null });
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return clientes;
            if (tabla === 'ordenes_pedido') return ordenes;
            if (tabla === 'factura_detalles') return detalles;
            return facturas;
        });

        await service.emitirFactura({
            cliente_id: CLIENTE_ID,
            orden_id: ORDEN_ID,
        });

        expect(detalles.insert).toHaveBeenCalledWith([
            expect.objectContaining({ descripcion: 'Corbata', precio_unitario: 30 }),
            expect.objectContaining({ descripcion: 'Camisa uniforme', precio_unitario: 60 }),
        ]);
        expect(sriService.procesarFacturaElectronica).toHaveBeenCalledWith(expect.objectContaining({
            items: expect.arrayContaining([
                expect.objectContaining({ descripcion: 'Corbata' }),
                expect.objectContaining({ descripcion: 'Camisa uniforme' }),
            ]),
        }));
    });

    it('suma varias órdenes y cancela el saldo de cada una', async () => {
        const clientes = consultaSupabase({ data: cliente, error: null });
        const ordenes = consultaSupabase(
            {
                data: [
                    {
                        id: ORDEN_ID,
                        cliente_id: CLIENTE_ID,
                        estado: 'Pendiente',
                        factura_id: null,
                        abono: 50,
                        saldo: 150,
                        subtotal: 200,
                        orden_detalles: [detalleOrden],
                    },
                    {
                        id: OTRA_ORDEN,
                        cliente_id: CLIENTE_ID,
                        estado: 'Pendiente',
                        factura_id: null,
                        abono: 0,
                        saldo: 80,
                        subtotal: 80,
                        orden_detalles: [{
                            tipo_item: 'Venta',
                            estado: 'Pendiente',
                            descripcion: 'Camisa',
                            cantidad: 1,
                            precio_unitario: 80,
                        }],
                    },
                ],
                error: null,
            },
            { data: { id: ORDEN_ID }, error: null },
            { data: { id: OTRA_ORDEN }, error: null },
        );
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 8, orden_id: ORDEN_ID }, error: null },
            { data: null, error: null },
        );
        const detalles = consultaSupabase({ data: null, error: null });
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return clientes;
            if (tabla === 'ordenes_pedido') return ordenes;
            if (tabla === 'factura_detalles') return detalles;
            return facturas;
        });

        await service.emitirFactura({
            cliente_id: CLIENTE_ID,
            orden_ids: [ORDEN_ID, OTRA_ORDEN],
        });

        expect(detalles.insert).toHaveBeenCalledWith([
            expect.objectContaining({ descripcion: 'Traje de lino', precio_unitario: 200 }),
            expect.objectContaining({ descripcion: 'Camisa', precio_unitario: 80 }),
        ]);
        expect(ordenes.update).toHaveBeenNthCalledWith(1, expect.objectContaining({
            factura_id: FACTURA_ID,
            abono: 200,
        }));
        expect(ordenes.update).toHaveBeenNthCalledWith(2, expect.objectContaining({
            factura_id: FACTURA_ID,
            abono: 80,
        }));
        expect(sriService.procesarFacturaElectronica).toHaveBeenCalledWith(expect.objectContaining({
            subtotal: 280,
        }));
    });

    it('revierte la cabecera si fallan los detalles', async () => {
        const clientes = consultaSupabase({ data: cliente, error: null });
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 1 }, error: null },
            { data: null, error: null },
        );
        const detalles = consultaSupabase({
            data: null,
            error: { code: '23502', message: 'not null' },
        });
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return clientes;
            if (tabla === 'factura_detalles') return detalles;
            return facturas;
        });

        await expect(service.emitirFactura({
            cliente_id: CLIENTE_ID,
            detalles: [{ descripcion: 'Traje', cantidad: 1, precio_unitario: 200 }],
        })).rejects.toBeInstanceOf(InternalServerErrorException);
        expect(facturas.delete).toHaveBeenCalled();
        expect(sriService.procesarFacturaElectronica).not.toHaveBeenCalled();
    });

    it('responde 409 si la orden ya tiene factura', async () => {
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return consultaSupabase({ data: cliente, error: null });
            return consultaSupabase({
                data: [{
                    id: ORDEN_ID,
                    cliente_id: CLIENTE_ID,
                    estado: 'Pendiente',
                    factura_id: FACTURA_ID,
                    abono: 50,
                    saldo: 150,
                    subtotal: 200,
                    orden_detalles: [detalleOrden],
                }],
                error: null,
            });
        });

        await expect(service.emitirFactura({
            cliente_id: CLIENTE_ID,
            orden_id: ORDEN_ID,
        })).rejects.toBeInstanceOf(ConflictException);
    });

    it('busca por nombre de cliente en la tabla embebida', async () => {
        const consulta = consultaSupabase({ data: [], count: 0, error: null });
        from.mockReturnValue(consulta);

        await service.obtenerTodas(1, 10, 'juan,nombres.eq.hack');

        expect(consulta.or).toHaveBeenCalledWith(
            'nombres.ilike.%juannombres.eq.hack%,apellidos.ilike.%juannombres.eq.hack%,cedula_ruc.ilike.%juannombres.eq.hack%',
            { foreignTable: 'clientes' },
        );
    });

    it('busca por número de factura (secuencial)', async () => {
        const consulta = consultaSupabase({ data: [], count: 0, error: null });
        from.mockReturnValue(consulta);

        await service.obtenerTodas(1, 10, '8');

        expect(consulta.or).toHaveBeenCalledWith(
            'secuencial_local.eq.8,numero_factura_sri.eq.8,numero_factura_sri.eq.000000008',
        );
    });

    it('busca por cédula exacta del cliente', async () => {
        const consulta = consultaSupabase({ data: [], count: 0, error: null });
        from.mockReturnValue(consulta);

        await service.obtenerTodas(1, 10, '1710034065');

        expect(consulta.eq).toHaveBeenCalledWith('clientes.cedula_ruc', '1710034065');
    });

    it('no aplica filtro cuando el search queda vacío al sanitizar', async () => {
        const consulta = consultaSupabase({ data: [], count: 0, error: null });
        from.mockReturnValue(consulta);

        await service.obtenerTodas(1, 10, ',,,%%%');

        expect(consulta.or).not.toHaveBeenCalled();
        expect(consulta.eq).not.toHaveBeenCalled();
    });

    it('responde 404 si la factura a consultar no existe', async () => {
        from.mockReturnValue(consultaSupabase({
            data: null,
            error: { code: 'PGRST116', message: 'no rows' },
        }));

        await expect(service.obtenerPorId(FACTURA_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('responde 409 si se intenta anular un comprobante autorizado', async () => {
        from.mockReturnValue(consultaSupabase({
            data: { id: FACTURA_ID, estado_sri: 'AUTORIZADO' },
            error: null,
        }));

        await expect(service.anularFactura(FACTURA_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('al anular suelta las órdenes y les devuelve el abono anterior', async () => {
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, estado_sri: 'RECHAZADO' }, error: null },
            { data: null, error: null },
        );
        const ordenes = consultaSupabase(
            {
                data: [{ id: ORDEN_ID, abono_antes_facturar: 50 }],
                error: null,
            },
            { data: null, error: null },
        );
        from.mockImplementation((tabla: string) => (
            tabla === 'ordenes_pedido' ? ordenes : facturas
        ));

        await expect(service.anularFactura(FACTURA_ID)).resolves.toEqual({
            mensaje: 'Factura anulada. Las órdenes asociadas recuperaron su saldo pendiente.',
        });
        expect(ordenes.update).toHaveBeenCalledWith({
            factura_id: null,
            abono: 50,
            abono_antes_facturar: null,
            saldo_antes_facturar: null,
        });
    });

    it('responde 404 si la factura a anular no existe', async () => {
        from.mockReturnValue(consultaSupabase({
            data: null,
            error: { code: 'PGRST116', message: 'no rows' },
        }));

        await expect(service.anularFactura(FACTURA_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('guarda el XML del comprobante autorizado y no un sobre SOAP', async () => {
        const clientes = consultaSupabase({ data: { ...cliente, correo: 'juan@example.com' }, error: null });
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 8 }, error: null },
            { data: null, error: null },
        );
        const detalles = consultaSupabase({ data: null, error: null });
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return clientes;
            if (tabla === 'factura_detalles') return detalles;
            return facturas;
        });

        await service.emitirFactura({
            cliente_id: CLIENTE_ID,
            detalles: [{ descripcion: 'Traje', cantidad: 1, precio_unitario: 200 }],
        });

        expect(facturas.update).toHaveBeenCalledWith(expect.objectContaining({
            estado_sri: 'AUTORIZADO',
            clave_acceso_sri: '1'.repeat(49),
            xml_url: '<factura id="comprobante">autorizada</factura>',
        }));
    });

    it('persiste clave y XML firmado aunque el SRI falle por conexión', async () => {
        sriService.procesarFacturaElectronica.mockResolvedValue({
            exito: false,
            estado: 'ERROR_CONEXION',
            claveAcceso: '3'.repeat(49),
            xmlFirmado: '<factura id="comprobante">firmada</factura>',
            xmlAutorizado: null,
            mensaje: 'Fallo al comunicar con el SRI.',
        });
        const clientes = consultaSupabase({ data: { ...cliente, correo: 'juan@example.com' }, error: null });
        const facturas = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 8 }, error: null },
            { data: null, error: null },
        );
        const detalles = consultaSupabase({ data: null, error: null });
        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return clientes;
            if (tabla === 'factura_detalles') return detalles;
            return facturas;
        });

        await service.emitirFactura({
            cliente_id: CLIENTE_ID,
            detalles: [{ descripcion: 'Traje', cantidad: 1, precio_unitario: 200 }],
        });

        expect(facturas.update).toHaveBeenCalledWith(expect.objectContaining({
            estado_sri: 'ERROR_CONEXION',
            clave_acceso_sri: '3'.repeat(49),
            xml_url: '<factura id="comprobante">firmada</factura>',
        }));
    });

    it('responde 409 si se pide RIDE de una factura no autorizada', async () => {
        from.mockReturnValue(consultaSupabase({
            data: { id: FACTURA_ID, estado_sri: 'PROCESANDO', xml_url: '<factura/>' },
            error: null,
        }));

        await expect(service.generarRide(FACTURA_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('genera el RIDE desde el XML autorizado guardado', async () => {
        const xml = `<?xml version="1.0"?>
<factura id="comprobante" version="1.1.0">
  <infoTributaria>
    <ambiente>1</ambiente><tipoEmision>1</tipoEmision>
    <razonSocial>Emisor</razonSocial><nombreComercial>Trajes</nombreComercial>
    <ruc>1753329182001</ruc><claveAcceso>${'1'.repeat(49)}</claveAcceso>
    <codDoc>01</codDoc><estab>001</estab><ptoEmi>001</ptoEmi>
    <secuencial>000000008</secuencial><dirMatriz>Quito</dirMatriz>
  </infoTributaria>
  <infoFactura>
    <fechaEmision>02/11/2026</fechaEmision>
    <tipoIdentificacionComprador>05</tipoIdentificacionComprador>
    <razonSocialComprador>Juan</razonSocialComprador>
    <identificacionComprador>1710034065</identificacionComprador>
    <totalSinImpuestos>10.00</totalSinImpuestos><totalDescuento>0.00</totalDescuento>
    <totalConImpuestos><totalImpuesto><codigo>2</codigo><codigoPorcentaje>0</codigoPorcentaje><baseImponible>10.00</baseImponible><valor>0.00</valor></totalImpuesto></totalConImpuestos>
    <importeTotal>10.00</importeTotal><moneda>DOLAR</moneda>
  </infoFactura>
  <detalles><detalle>
    <codigoPrincipal>P-001</codigoPrincipal><descripcion>Item</descripcion>
    <cantidad>1.00</cantidad><precioUnitario>10.00</precioUnitario>
    <descuento>0.00</descuento><precioTotalSinImpuesto>10.00</precioTotalSinImpuesto>
  </detalle></detalles>
</factura>`;
        from.mockReturnValue(consultaSupabase({
            data: {
                id: FACTURA_ID,
                estado_sri: 'AUTORIZADO',
                xml_url: xml,
                clave_acceso_sri: '1'.repeat(49),
                numero_factura_sri: '000000008',
                secuencial_local: 8,
            },
            error: null,
        }));

        const ride = await service.generarRide(FACTURA_ID);
        expect(ride.filename).toBe('RIDE-001-001-000000008.pdf');
        expect(ride.buffer.subarray(0, 4).toString()).toBe('%PDF');
    });

    it('al reintentar reutiliza la clave y el XML firmado guardados', async () => {
        const clave = '2'.repeat(49);
        const xmlFirmado = '<factura id="comprobante">firmada</factura>';
        const facturas = consultaSupabase(
            {
                data: {
                    id: FACTURA_ID,
                    estado_sri: 'ERROR_CONEXION',
                    secuencial_local: 8,
                    subtotal_factura: 200,
                    metodo_pago: 'Efectivo',
                    clave_acceso_sri: clave,
                    xml_url: xmlFirmado,
                    clientes: { ...cliente, correo: 'juan@example.com' },
                    factura_detalles: [detalleOrden],
                },
                error: null,
            },
            { data: [], error: null },
            { data: null, error: null },
        );
        from.mockReturnValue(facturas);

        await service.reintentarSri(FACTURA_ID);

        expect(sriService.procesarFacturaElectronica).toHaveBeenCalledWith(expect.objectContaining({
            claveAcceso: clave,
            xmlFirmado,
        }));
    });

    it('si está PROCESANDO solo consulta autorización sin retransmitir', async () => {
        const clave = '2'.repeat(49);
        const xmlFirmado = '<factura id="comprobante">firmada</factura>';
        const facturas = consultaSupabase(
            {
                data: {
                    id: FACTURA_ID,
                    estado_sri: 'PROCESANDO',
                    secuencial_local: 8,
                    subtotal_factura: 200,
                    metodo_pago: 'Efectivo',
                    clave_acceso_sri: clave,
                    xml_url: xmlFirmado,
                    clientes: { ...cliente, correo: 'juan@example.com' },
                    factura_detalles: [detalleOrden],
                },
                error: null,
            },
            { data: null, error: null },
        );
        from.mockReturnValue(facturas);

        await service.reintentarSri(FACTURA_ID);

        expect(sriService.consultarAutorizacion).toHaveBeenCalledWith({
            claveAcceso: clave,
            xmlFirmado,
        });
        expect(sriService.procesarFacturaElectronica).not.toHaveBeenCalled();
    });

    it('rechaza reenviar correo si la factura no está autorizada por el SRI', async () => {
        from.mockImplementation((tabla: string) => {
            if (tabla === 'facturas') {
                return consultaSupabase({
                    data: {
                        id: FACTURA_ID,
                        estado_sri: 'PROCESANDO',
                        clientes: { ...cliente, correo: 'juan@example.com' },
                    },
                    error: null,
                });
            }
            return consultaSupabase({ data: [], error: null });
        });

        await expect(service.reenviarCorreoFactura(FACTURA_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('permite facturar varias órdenes combinadas con ítems de venta directa', async () => {
        const ordenesQuery = consultaSupabase(
            {
                data: [
                    {
                        id: ORDEN_ID,
                        cliente_id: CLIENTE_ID,
                        factura_id: null,
                        subtotal: 200,
                        abono: 50,
                        saldo: 150,
                        orden_detalles: [detalleOrden],
                    },
                    {
                        id: OTRA_ORDEN,
                        cliente_id: CLIENTE_ID,
                        factura_id: null,
                        subtotal: 80,
                        abono: 0,
                        saldo: 80,
                        orden_detalles: [
                            {
                                tipo_item: 'Arreglos',
                                estado: 'Terminado',
                                descripcion: 'Bastilla pantalón',
                                cantidad: 1,
                                precio_unitario: 80,
                            },
                        ],
                    },
                ],
                error: null,
            },
            { data: { id: ORDEN_ID }, error: null },
            { data: { id: OTRA_ORDEN }, error: null },
        );
        const facturasQuery = consultaSupabase(
            { data: { id: FACTURA_ID, secuencial_local: 15, subtotal_factura: 305, total_factura: 305 }, error: null },
            { data: null, error: null },
        );
        const facturaDetallesQuery = consultaSupabase({ data: null, error: null });

        from.mockImplementation((tabla: string) => {
            if (tabla === 'clientes') return consultaSupabase({ data: cliente, error: null });
            if (tabla === 'ordenes_pedido') return ordenesQuery;
            if (tabla === 'facturas') return facturasQuery;
            return facturaDetallesQuery;
        });

        await service.emitirFactura({
            cliente_id: CLIENTE_ID,
            orden_ids: [ORDEN_ID, OTRA_ORDEN],
            detalles: [
                { descripcion: 'Corbata seda (venta directa)', cantidad: 1, precio_unitario: 25 },
            ],
            metodo_pago: 'Efectivo',
        });

        expect(facturasQuery.insert).toHaveBeenCalledWith([
            expect.objectContaining({
                subtotal_factura: 305,
                total_factura: 305,
            }),
        ]);
        expect(facturaDetallesQuery.insert).toHaveBeenCalledWith([
            expect.objectContaining({ descripcion: 'Traje de lino', precio_unitario: 200 }),
            expect.objectContaining({ descripcion: 'Bastilla pantalón', precio_unitario: 80 }),
            expect.objectContaining({ descripcion: 'Corbata seda (venta directa)', precio_unitario: 25 }),
        ]);
    });

    it('emite nota de crédito SRI, anula la factura autorizada y restaura sus órdenes', async () => {
        const facturasQuery = consultaSupabase(
            {
                data: {
                    id: FACTURA_ID,
                    cliente_id: CLIENTE_ID,
                    estado_sri: 'AUTORIZADO',
                    secuencial_local: 12,
                    numero_factura_sri: '000000012',
                    subtotal_factura: 200,
                    total_factura: 200,
                    fecha_emision: '2026-11-29T15:00:00.000Z',
                    clientes: { ...cliente, correo: 'juan@example.com' },
                    factura_detalles: [detalleOrden],
                },
                error: null,
            },
            { data: null, error: null },
        );
        const notasCreditoQuery = consultaSupabase(
            { data: [], error: null },
            { data: { id: 'nc-1', secuencial_local: 1, estado_sri: 'PROCESANDO' }, error: null },
            { data: { id: 'nc-1', secuencial_local: 1, estado_sri: 'AUTORIZADO' }, error: null },
        );
        const ordenesQuery = consultaSupabase(
            { data: [], error: null },
            { data: [{ id: ORDEN_ID, abono_antes_facturar: 50 }], error: null },
            { data: null, error: null },
        );

        from.mockImplementation((tabla: string) => {
            if (tabla === 'facturas') return facturasQuery;
            if (tabla === 'notas_credito') return notasCreditoQuery;
            return ordenesQuery;
        });

        const res = await service.emitirNotaCredito(FACTURA_ID, 'Error en datos del cliente');

        expect(sriService.procesarNotaCreditoElectronica).toHaveBeenCalledWith(expect.objectContaining({
            secuencial: '000000001',
            numDocModificado: '001-001-000000012',
            motivo: 'Error en datos del cliente',
            subtotal: 200,
        }));
        expect(facturasQuery.update).toHaveBeenCalledWith({ estado_sri: 'ANULADA' });
        expect(ordenesQuery.update).toHaveBeenCalledWith({
            factura_id: null,
            abono: 50,
            abono_antes_facturar: null,
            saldo_antes_facturar: null,
        });
        expect(res.sri.estado).toBe('AUTORIZADO');
    });

    it('rechaza emitir nota de crédito si la factura no está autorizada', async () => {
        from.mockImplementation((tabla: string) => {
            if (tabla === 'facturas') {
                return consultaSupabase({
                    data: {
                        id: FACTURA_ID,
                        estado_sri: 'RECHAZADO',
                        clientes: cliente,
                        factura_detalles: [detalleOrden],
                    },
                    error: null,
                });
            }
            return consultaSupabase({ data: [], error: null });
        });

        await expect(service.emitirNotaCredito(FACTURA_ID)).rejects.toBeInstanceOf(ConflictException);
    });
});
