import {
    Injectable,
    InternalServerErrorException,
    Logger,
    NotFoundException,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../../config/supabase.service';
import { CorreoAdjunto, CorreoClient } from './correo.client';
import {
    ContextoFacturaCorreo,
    ContextoOrdenCorreo,
    formatearNumeroOrden,
    htmlFacturaCliente,
    htmlListoParaPruebaCliente,
    htmlOrdenPedidoCliente,
    htmlPedidoTerminadoCliente,
    htmlRecordatorioNegocio,
    textoCliente,
    textoFacturaCliente,
    textoOrdenPedidoCliente,
    textoRecordatorioNegocio,
} from './mensajeria.templates';
import {
    ContextoPlantilla,
    TipoMensaje,
    tipoMensajePorEstadoLinea,
} from './mensajeria.tipos';
import { normalizarTelefonoEc } from './telefono';
import { WhatsAppClient } from './whatsapp.client';

const HORA_RECORDATORIOS_EC_DEFAULT = 8;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface AvisoEstadoInput {
    detalleId: string;
    ordenId: string;
    estado: string;
    fechaEntrega?: string;
    descripcion?: string;
}

export interface CorreoOrdenPedidoInput extends ContextoOrdenCorreo {
    ordenId: string;
    clienteId?: string | null;
    correoCliente?: string | null;
    pdfBuffer: Buffer;
    pdfFilename: string;
}

export interface CorreoFacturaInput extends ContextoFacturaCorreo {
    facturaId: string;
    ordenId?: string | null;
    clienteId?: string | null;
    correoCliente?: string | null;
    ridePdfBuffer: Buffer;
    rideFilename: string;
    xmlAutorizado?: string;
    xmlFilename?: string;
}

@Injectable()
export class MensajeriaService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(MensajeriaService.name);
    private timerRecordatorios?: NodeJS.Timeout;
    private corriendoRecordatorios = false;

    constructor(
        private readonly supabase: SupabaseService,
        private readonly whatsapp: WhatsAppClient,
        private readonly correo: CorreoClient,
        private readonly config: ConfigService,
    ) { }

    onModuleInit() {
        this.programarSiguienteRecordatorio();
    }

    onModuleDestroy() {
        if (this.timerRecordatorios) clearTimeout(this.timerRecordatorios);
    }

    private programarSiguienteRecordatorio() {
        const horaRaw = Number(this.config.get<string>('RECORDATORIO_HORA_EC'));
        const horaObjetivo = Number.isInteger(horaRaw) && horaRaw >= 0 && horaRaw <= 23
            ? horaRaw
            : HORA_RECORDATORIOS_EC_DEFAULT;
        const esperaMs = this.msHastaProximaHoraEcuador(horaObjetivo);

        this.timerRecordatorios = setTimeout(() => {
            void this.procesarRecordatorios()
                .catch((err) => {
                    this.logger.error(`Job recordatorios: ${err instanceof Error ? err.message : err}`);
                })
                .finally(() => {
                    this.programarSiguienteRecordatorio();
                });
        }, esperaMs);
    }

    /** Aviso WhatsApp al cliente al pasar a Listo para Prueba / Terminado. */
    async avisarPorEstado(input: AvisoEstadoInput) {
        const tipo = tipoMensajePorEstadoLinea(input.estado);
        if (!tipo) {
            return { enviado: false, motivo: 'estado_sin_aviso' as const };
        }

        const contexto = await this.cargarContextoOrden(input.ordenId, input.detalleId, {
            fechaEntrega: input.fechaEntrega,
            descripcionLinea: input.descripcion,
        });
        if (!contexto) {
            return { enviado: false, motivo: 'sin_contexto' as const };
        }

        if (tipo === 'TERMINADO' && !contexto.ordenCompletaTerminada) {
            return { enviado: false, motivo: 'orden_incompleta' as const };
        }

        const texto = textoCliente(tipo, contexto.plantilla);
        const resultadoWa = await this.enviarWhatsAppClienteYRegistrar({
            tipo,
            clienteId: contexto.clienteId,
            ordenId: input.ordenId,
            detalleId: input.detalleId,
            telefonoRaw: contexto.telefonoRaw,
            ctx: contexto.plantilla,
            texto,
        });

        if (tipo === 'LISTO_PARA_PRUEBA' && contexto.correoRaw) {
            try {
                const numeroFormateado = formatearNumeroOrden(contexto.plantilla.numeroOrden);
                await this.correo.enviar({
                    para: contexto.correoRaw,
                    asunto: `Tu prenda está lista para prueba (${numeroFormateado}) — Trajes El Buen Vestir`,
                    html: htmlListoParaPruebaCliente(contexto.plantilla),
                    texto,
                });
            } catch (err) {
                this.logger.warn(
                    `Correo Listo para Prueba falló para orden ${input.ordenId}: ${err instanceof Error ? err.message : err}`,
                );
            }
        } else if (tipo === 'TERMINADO' && contexto.correoRaw) {
            try {
                const numeroFormateado = formatearNumeroOrden(contexto.plantilla.numeroOrden);
                await this.correo.enviar({
                    para: contexto.correoRaw,
                    asunto: `Tu pedido ${numeroFormateado} está listo para retirar — Trajes El Buen Vestir`,
                    html: htmlPedidoTerminadoCliente(contexto.plantilla),
                    texto,
                });
            } catch (err) {
                this.logger.warn(
                    `Correo Pedido Terminado falló para orden ${input.ordenId}: ${err instanceof Error ? err.message : err}`,
                );
            }
        }

        return resultadoWa;
    }

    /**
     * Recordatorio al NEGOCIO (correo + Evolution), 2 días antes de fecha_entrega de la línea.
     * No se envía al cliente.
     */
    async procesarRecordatorios() {
        if (this.corriendoRecordatorios) return { procesados: 0 };
        this.corriendoRecordatorios = true;
        try {
            const fechaObjetivo = this.fechaEcuadorMasDias(2);
            const { data: lineas, error } = await this.supabase.getClient()
                .from('orden_detalles')
                .select('id, orden_id, estado, fecha_entrega, descripcion, tipo_item, ordenes_pedido!inner(id, numero_orden, cliente_id, clientes(id, nombres, apellidos, telefono))')
                .eq('fecha_entrega', fechaObjetivo)
                .neq('estado', 'Anulada')
                .neq('estado', 'Entregado')
                .limit(200);

            if (error) {
                this.logger.error(`No se pudieron listar recordatorios [${error.code}] ${error.message}`);
                return { procesados: 0 };
            }

            let procesados = 0;
            for (const linea of lineas ?? []) {
                const previo = await this.buscarUltimoEnvio(linea.id, 'RECORDATORIO');
                if (previo?.estado === 'ENVIADO') continue;

                type ClienteEmb = { id: string; nombres?: string; apellidos?: string; telefono?: string };
                type OrdenEmb = {
                    id: string;
                    numero_orden: number;
                    cliente_id: string;
                    clientes?: ClienteEmb | ClienteEmb[] | null;
                };
                const orden = uno(linea.ordenes_pedido as unknown as OrdenEmb | OrdenEmb[] | null);
                const cliente = uno(orden?.clientes ?? null);
                if (!orden || !cliente) continue;

                const ctx: ContextoPlantilla & { tipoItem?: string; estado?: string } = {
                    nombreCliente: `${cliente.nombres ?? ''} ${cliente.apellidos ?? ''}`.trim(),
                    numeroOrden: orden.numero_orden,
                    fechaEntrega: String(linea.fecha_entrega),
                    descripcionLinea: linea.descripcion,
                    tipoItem: linea.tipo_item,
                    estado: linea.estado,
                };

                await this.enviarRecordatorioNegocio({
                    clienteId: cliente.id,
                    ordenId: orden.id,
                    detalleId: linea.id,
                    ctx,
                    registroPrevio: previo,
                });
                procesados += 1;
            }
            return { procesados, fecha_objetivo: fechaObjetivo };
        } finally {
            this.corriendoRecordatorios = false;
        }
    }

    /** Envío automático de Orden de Pedido (creación o actualización) con PDF adjunto al correo del cliente. */
    async enviarCorreoOrdenPedido(input: CorreoOrdenPedidoInput) {
        const correo = input.correoCliente?.trim();
        const numeroFormateado = formatearNumeroOrden(input.numeroOrden);
        const plantilla = input.esActualizacion ? 'orden_actualizada' : 'orden_creada';

        if (!correo) {
            await this.insertarLog({
                cliente_id: input.clienteId ?? null,
                orden_id: input.ordenId,
                detalle_id: null,
                tipo: 'ORDEN_PEDIDO',
                telefono: '',
                plantilla,
                estado: 'OMITIDO',
                intentos: 0,
                error: 'Cliente sin correo registrado.',
                payload: {
                    canal: 'correo',
                    numero_orden: numeroFormateado,
                    es_actualizacion: Boolean(input.esActualizacion),
                },
            });
            return { enviado: false, motivo: 'sin_correo' as const };
        }

        const asunto = input.esActualizacion
            ? `Actualización de tu Orden de Pedido ${numeroFormateado} — Trajes El Buen Vestir`
            : `Tu Orden de Pedido ${numeroFormateado} — Trajes El Buen Vestir`;

        const resultado = await this.correo.enviar({
            para: correo,
            asunto,
            html: htmlOrdenPedidoCliente(input),
            texto: textoOrdenPedidoCliente(input),
            adjuntos: [
                {
                    filename: input.pdfFilename,
                    content: input.pdfBuffer,
                    contentType: 'application/pdf',
                },
            ],
        });

        await this.insertarLog({
            cliente_id: input.clienteId ?? null,
            orden_id: input.ordenId,
            detalle_id: null,
            tipo: 'ORDEN_PEDIDO',
            telefono: correo,
            plantilla,
            estado: resultado.ok ? 'ENVIADO' : (resultado.omitido ? 'OMITIDO' : 'ERROR'),
            intentos: resultado.omitido ? 0 : 1,
            error: resultado.ok ? null : (resultado.error ?? 'Error al enviar correo'),
            provider_message_id: resultado.messageId ?? null,
            payload: {
                canal: 'correo',
                correo,
                numero_orden: numeroFormateado,
                es_actualizacion: Boolean(input.esActualizacion),
                adjunto: input.pdfFilename,
            },
        });

        return {
            enviado: resultado.ok,
            motivo: resultado.ok ? 'ok' : (resultado.omitido ? 'omitido' : 'error'),
            error: resultado.error,
        };
    }

    /** Envío automático de Factura Electrónica autorizada (RIDE PDF + XML autorizado) al correo del cliente. */
    async enviarCorreoFactura(input: CorreoFacturaInput) {
        const correo = input.correoCliente?.trim();
        if (!correo) {
            await this.insertarLog({
                cliente_id: input.clienteId ?? null,
                orden_id: input.ordenId ?? null,
                detalle_id: null,
                tipo: 'FACTURA',
                telefono: '',
                plantilla: 'factura_cliente',
                estado: 'OMITIDO',
                intentos: 0,
                error: 'Cliente sin correo registrado.',
                payload: {
                    canal: 'correo',
                    factura_id: input.facturaId,
                    numero_comprobante: input.numeroComprobante,
                },
            });
            return { enviado: false, motivo: 'sin_correo' as const };
        }

        const adjuntos: CorreoAdjunto[] = [
            {
                filename: input.rideFilename,
                content: input.ridePdfBuffer,
                contentType: 'application/pdf',
            },
        ];
        if (input.xmlAutorizado && input.xmlFilename) {
            adjuntos.push({
                filename: input.xmlFilename,
                content: Buffer.from(input.xmlAutorizado, 'utf8'),
                contentType: 'application/xml',
            });
        }

        const incluyeXml = Boolean(input.xmlAutorizado && input.xmlFilename);
        const contextoCorreo: ContextoFacturaCorreo = {
            ...input,
            incluyeXml,
        };

        const resultado = await this.correo.enviar({
            para: correo,
            asunto: `Factura Electrónica ${input.numeroComprobante} — Trajes El Buen Vestir`,
            html: htmlFacturaCliente(contextoCorreo),
            texto: textoFacturaCliente(contextoCorreo),
            adjuntos,
        });

        await this.insertarLog({
            cliente_id: input.clienteId ?? null,
            orden_id: input.ordenId ?? null,
            detalle_id: null,
            tipo: 'FACTURA',
            telefono: correo,
            plantilla: 'factura_cliente',
            estado: resultado.ok ? 'ENVIADO' : (resultado.omitido ? 'OMITIDO' : 'ERROR'),
            intentos: resultado.omitido ? 0 : 1,
            error: resultado.ok ? null : (resultado.error ?? 'Error al enviar correo'),
            provider_message_id: resultado.messageId ?? null,
            payload: {
                canal: 'correo',
                correo,
                factura_id: input.facturaId,
                numero_comprobante: input.numeroComprobante,
                adjuntos: adjuntos.map((a) => a.filename),
            },
        });

        return {
            enviado: resultado.ok,
            motivo: resultado.ok ? 'ok' : (resultado.omitido ? 'omitido' : 'error'),
            error: resultado.error,
        };
    }

    async reintentar(id: string) {
        const { data: registro, error } = await this.supabase.getClient()
            .from('mensaje_envios')
            .select('*')
            .eq('id', id)
            .single();

        if (error && error.code !== 'PGRST116') {
            throw new InternalServerErrorException('No se pudo consultar el mensaje.');
        }
        if (error || !registro) {
            throw new NotFoundException('Mensaje no encontrado.');
        }
        if (registro.estado === 'ENVIADO') {
            return { mensaje: 'El mensaje ya fue enviado.', registro };
        }

        const ctx = (registro.payload?.contexto ?? {}) as ContextoPlantilla & { tipoItem?: string; estado?: string };
        const tipo = registro.tipo as TipoMensaje;
        const intentos = Number(registro.intentos || 0) + 1;

        if (tipo === 'RECORDATORIO') {
            const resultado = await this.despacharRecordatorioNegocio(ctx);
            const update = {
                estado: resultado.ok ? 'ENVIADO' : (resultado.omitido ? 'OMITIDO' : 'ERROR'),
                intentos,
                error: resultado.ok ? null : (resultado.error ?? 'Error'),
                provider_message_id: resultado.messageId ?? null,
                payload: { ...(registro.payload ?? {}), ultimo_resultado: resultado.detalle },
                updated_at: new Date().toISOString(),
            };
            const { data: actualizado, error: errUp } = await this.supabase.getClient()
                .from('mensaje_envios')
                .update(update)
                .eq('id', id)
                .select()
                .single();
            if (errUp) throw new InternalServerErrorException('No se pudo actualizar el reintento.');
            return { mensaje: resultado.ok ? 'Reenviado correctamente' : 'Reintento fallido', registro: actualizado };
        }

        const texto = (registro.payload?.texto as string)
            || textoCliente(tipo, {
                nombreCliente: ctx.nombreCliente || 'cliente',
                numeroOrden: ctx.numeroOrden || '',
                fechaEntrega: ctx.fechaEntrega,
            });
        const telefono = registro.telefono || normalizarTelefonoEc(registro.telefono);
        if (!telefono) {
            throw new InternalServerErrorException('El registro no tiene teléfono válido para reintentar.');
        }

        const resultado = await this.whatsapp.enviarTexto({ telefonoE164: telefono, texto });
        const update = {
            estado: resultado.ok ? 'ENVIADO' : (resultado.omitido ? 'OMITIDO' : 'ERROR'),
            intentos,
            error: resultado.ok ? null : (resultado.error ?? 'Error'),
            provider_message_id: resultado.messageId ?? null,
            updated_at: new Date().toISOString(),
        };
        const { data: actualizado, error: errUp } = await this.supabase.getClient()
            .from('mensaje_envios')
            .update(update)
            .eq('id', id)
            .select()
            .single();
        if (errUp) throw new InternalServerErrorException('No se pudo actualizar el reintento.');
        return { mensaje: resultado.ok ? 'Reenviado correctamente' : 'Reintento fallido', registro: actualizado };
    }

    async listarFallidos(limit = 50) {
        const { data, error } = await this.supabase.getClient()
            .from('mensaje_envios')
            .select('*')
            .in('estado', ['ERROR', 'OMITIDO', 'PENDIENTE'])
            .order('created_at', { ascending: false })
            .limit(Math.min(100, Math.max(1, limit)));

        if (error) throw new InternalServerErrorException('No se pudieron listar los mensajes.');
        return { data: data ?? [] };
    }

    private async enviarRecordatorioNegocio(args: {
        clienteId: string;
        ordenId: string;
        detalleId: string;
        ctx: ContextoPlantilla & { tipoItem?: string; estado?: string };
        registroPrevio?: { id: string; intentos?: number | null } | null;
    }) {
        const resultado = await this.despacharRecordatorioNegocio(args.ctx);
        const telefonoNegocio = this.telefonoNegocio() || '';
        const estado = resultado.ok ? 'ENVIADO' : (resultado.omitido ? 'OMITIDO' : 'ERROR');
        const payload = {
            destinatario: 'negocio',
            contexto: args.ctx,
            texto: textoRecordatorioNegocio(args.ctx),
            ultimo_resultado: resultado.detalle,
        };

        if (args.registroPrevio?.id) {
            const { data, error } = await this.supabase.getClient()
                .from('mensaje_envios')
                .update({
                    telefono: telefonoNegocio,
                    estado,
                    intentos: Number(args.registroPrevio.intentos || 0) + (resultado.omitido ? 0 : 1),
                    error: resultado.ok ? null : (resultado.error ?? 'Error'),
                    provider_message_id: resultado.messageId ?? null,
                    payload,
                    updated_at: new Date().toISOString(),
                })
                .eq('id', args.registroPrevio.id)
                .select()
                .single();
            if (error) {
                this.logger.error(`No se pudo actualizar mensaje_envios [${error.code}] ${error.message}`);
                return null;
            }
            return data;
        }

        return this.insertarLog({
            cliente_id: args.clienteId,
            orden_id: args.ordenId,
            detalle_id: args.detalleId,
            tipo: 'RECORDATORIO',
            telefono: telefonoNegocio,
            plantilla: 'recordatorio_negocio',
            estado,
            intentos: resultado.omitido ? 0 : 1,
            error: resultado.ok ? null : (resultado.error ?? 'Error'),
            provider_message_id: resultado.messageId ?? null,
            payload,
        });
    }

    private async despacharRecordatorioNegocio(
        ctx: ContextoPlantilla & { tipoItem?: string; estado?: string },
    ) {
        const emailNegocio = this.config.get<string>('NEGOCIO_EMAIL')?.trim();
        const telefono = this.telefonoNegocio();
        const texto = textoRecordatorioNegocio(ctx);
        const html = htmlRecordatorioNegocio(ctx);
        const detalle: Record<string, unknown> = {};

        let okAlgo = false;
        let omitidoTodo = true;
        const errores: string[] = [];
        let messageId: string | undefined;

        if (emailNegocio) {
            const mail = await this.correo.enviar({
                para: emailNegocio,
                asunto: `Recordatorio entrega ORD-${ctx.numeroOrden} (${ctx.fechaEntrega})`,
                html,
                texto,
            });
            detalle.correo = mail;
            if (mail.ok) {
                okAlgo = true;
                omitidoTodo = false;
                messageId = mail.messageId;
            } else if (!mail.omitido) {
                omitidoTodo = false;
                errores.push(mail.error || 'Error correo');
            }
        } else {
            detalle.correo = { omitido: true, error: 'Falta NEGOCIO_EMAIL' };
        }

        if (telefono) {
            const wa = await this.whatsapp.enviarTexto({ telefonoE164: telefono, texto });
            detalle.whatsapp = wa;
            if (wa.ok) {
                okAlgo = true;
                omitidoTodo = false;
                messageId = messageId || wa.messageId;
            } else if (!wa.omitido) {
                omitidoTodo = false;
                errores.push(wa.error || 'Error WhatsApp');
            }
        } else {
            detalle.whatsapp = { omitido: true, error: 'Falta NEGOCIO_WHATSAPP (celular)' };
        }

        if (okAlgo) {
            return { ok: true, omitido: false, messageId, detalle };
        }
        if (omitidoTodo) {
            return { ok: false, omitido: true, error: 'Correo y WhatsApp del negocio no configurados.', detalle };
        }
        return { ok: false, omitido: false, error: errores.join('; ') || 'Error en recordatorio', detalle };
    }

    private async enviarWhatsAppClienteYRegistrar(args: {
        tipo: TipoMensaje;
        clienteId: string;
        ordenId: string;
        detalleId: string;
        telefonoRaw?: string | null;
        ctx: ContextoPlantilla;
        texto: string;
    }) {
        const telefono = normalizarTelefonoEc(args.telefonoRaw);
        const payload = {
            destinatario: 'cliente',
            contexto: args.ctx,
            texto: args.texto,
        };

        if (!telefono) {
            const registro = await this.insertarLog({
                cliente_id: args.clienteId,
                orden_id: args.ordenId,
                detalle_id: args.detalleId,
                tipo: args.tipo,
                telefono: args.telefonoRaw || '',
                plantilla: null,
                estado: 'OMITIDO',
                intentos: 0,
                error: 'Teléfono móvil del cliente inválido o ausente.',
                payload,
            });
            return { enviado: false, motivo: 'telefono_invalido' as const, registro };
        }

        const resultado = await this.whatsapp.enviarTexto({
            telefonoE164: telefono,
            texto: args.texto,
        });

        const registro = await this.insertarLog({
            cliente_id: args.clienteId,
            orden_id: args.ordenId,
            detalle_id: args.detalleId,
            tipo: args.tipo,
            telefono,
            plantilla: null,
            estado: resultado.ok ? 'ENVIADO' : (resultado.omitido ? 'OMITIDO' : 'ERROR'),
            intentos: 1,
            error: resultado.ok ? null : (resultado.error ?? 'Error'),
            provider_message_id: resultado.messageId ?? null,
            payload,
        });

        return {
            enviado: Boolean(resultado.ok),
            motivo: resultado.ok ? 'ok' as const : (resultado.omitido ? 'omitido' as const : 'error' as const),
            registro,
        };
    }

    private telefonoNegocio(): string | null {
        const raw = this.config.get<string>('NEGOCIO_WHATSAPP')?.trim();
        if (!raw) return null;
        if (raw.endsWith('@g.us')) return raw;
        return normalizarTelefonoEc(raw);
    }

    private async insertarLog(fila: Record<string, unknown>) {
        const { data, error } = await this.supabase.getClient()
            .from('mensaje_envios')
            .insert([{ ...fila, updated_at: new Date().toISOString() }])
            .select()
            .single();

        if (error) {
            this.logger.error(`No se pudo guardar mensaje_envios [${error.code}] ${error.message}`);
            return null;
        }
        return data;
    }

    private async buscarUltimoEnvio(
        detalleId: string,
        tipo: TipoMensaje,
    ): Promise<{ id: string; estado: string; intentos?: number | null } | null> {
        const { data, error } = await this.supabase.getClient()
            .from('mensaje_envios')
            .select('id, estado, intentos')
            .eq('detalle_id', detalleId)
            .eq('tipo', tipo)
            .order('created_at', { ascending: false })
            .limit(1);

        if (error) {
            this.logger.error(`No se pudo verificar envío previo [${error.code}] ${error.message}`);
            return null;
        }
        return (data?.[0] as { id: string; estado: string; intentos?: number | null } | undefined) ?? null;
    }

    private async cargarContextoOrden(
        ordenId: string,
        detalleId: string,
        extras: { fechaEntrega?: string; descripcionLinea?: string },
    ) {
        const { data, error } = await this.supabase.getClient()
            .from('ordenes_pedido')
            .select('id, numero_orden, cliente_id, clientes(id, nombres, apellidos, telefono, correo), orden_detalles(id, estado, fecha_entrega, descripcion)')
            .eq('id', ordenId)
            .single();

        if (error || !data) {
            this.logger.error(`Contexto orden ${ordenId}: ${error?.message ?? 'sin data'}`);
            return null;
        }

        type ClienteEmb = { id: string; nombres?: string; apellidos?: string; telefono?: string; correo?: string };
        const cliente = uno(data.clientes as unknown as ClienteEmb | ClienteEmb[] | null);
        if (!cliente) return null;

        const detalles = lista(
            data.orden_detalles as unknown as Array<{
                id: string;
                estado?: string;
                fecha_entrega?: string;
                descripcion?: string;
            }> | null,
        );
        const detalle = detalles.find((d) => d.id === detalleId);
        const activos = detalles.filter((d) => d.estado !== 'Anulada');
        const ordenCompletaTerminada = activos.length > 0
            && activos.every((d) => d.estado === 'Terminado' || d.estado === 'Entregado');

        return {
            clienteId: cliente.id,
            telefonoRaw: cliente.telefono,
            correoRaw: cliente.correo?.trim() || null,
            ordenCompletaTerminada,
            plantilla: {
                nombreCliente: `${cliente.nombres ?? ''} ${cliente.apellidos ?? ''}`.trim(),
                numeroOrden: data.numero_orden,
                fechaEntrega: extras.fechaEntrega || detalle?.fecha_entrega,
                descripcionLinea: extras.descripcionLinea || detalle?.descripcion,
            } satisfies ContextoPlantilla,
        };
    }

    private msHastaProximaHoraEcuador(horaObjetivo: number): number {
        const ahora = new Date();
        const partes = new Intl.DateTimeFormat('en-US', {
            timeZone: 'America/Guayaquil',
            hour12: false,
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        }).formatToParts(ahora);
        const h = Number(partes.find((p) => p.type === 'hour')?.value ?? 0) % 24;
        const m = Number(partes.find((p) => p.type === 'minute')?.value ?? 0);
        const s = Number(partes.find((p) => p.type === 'second')?.value ?? 0);

        const actualSeg = h * 3600 + m * 60 + s;
        const objetivoSeg = horaObjetivo * 3600;
        let diffSeg = objetivoSeg - actualSeg;
        if (diffSeg <= 0) diffSeg += 24 * 3600;
        return Math.min(MAX_TIMEOUT_MS, Math.max(1000, diffSeg * 1000));
    }

    private fechaEcuadorMasDias(dias: number): string {
        const ahora = new Date();
        const enEc = new Date(ahora.toLocaleString('en-US', { timeZone: 'America/Guayaquil' }));
        enEc.setDate(enEc.getDate() + dias);
        return new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Guayaquil',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        }).format(enEc);
    }
}

function uno<T>(valor: T | T[] | null | undefined): T | null {
    if (valor == null) return null;
    return Array.isArray(valor) ? (valor[0] ?? null) : valor;
}

function lista<T>(valor: T | T[] | null | undefined): T[] {
    if (valor == null) return [];
    return Array.isArray(valor) ? valor : [valor];
}
