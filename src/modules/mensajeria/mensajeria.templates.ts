import { ContextoPlantilla, TipoMensaje } from './mensajeria.tipos';

const COLOR = {
    rojoMarca: '#C1121F',
    vino: '#722F37',
    negro: '#111111',
    grisMarca: '#333333',
    grisClaro: '#F4F1EC',
    plomoSuave: '#F2F2F2',
    borde: '#E5E0D8',
    textoSuave: '#666666',
};

export interface OrdenDetalleCorreo {
    descripcion: string;
    tipoItem?: string;
    cantidad: number;
    precioUnitario: number;
    estado?: string;
    fechaEntrega?: string;
}

export interface ContextoOrdenCorreo {
    nombreCliente: string;
    numeroOrden: string | number;
    esActualizacion?: boolean;
    fechaEmision?: string;
    subtotal: number;
    abono: number;
    saldo: number;
    detalles: OrdenDetalleCorreo[];
}

export interface ContextoFacturaCorreo {
    nombreCliente: string;
    numeroComprobante: string;
    claveAcceso: string;
    fechaEmision: string;
    total: number;
    incluyeXml?: boolean;
}

/** Textos para WhatsApp (Evolution) — avisos al cliente. */
export function textoCliente(tipo: TipoMensaje, ctx: ContextoPlantilla): string {
    const nombre = ctx.nombreCliente.trim() || 'cliente';
    const orden = String(ctx.numeroOrden);
    switch (tipo) {
        case 'LISTO_PARA_PRUEBA':
            return `Estimado/a ${nombre}, su pedido ORD-${orden} ya está listo para prueba. Puede acercarse para la prueba y toma de medidas de su confección.`;
        case 'TERMINADO':
            return `Estimado/a ${nombre}, su pedido ORD-${orden} ya está realizado y listo para retirar.`;
        case 'FACTURA':
            return `Estimado/a ${nombre}, su factura del pedido ORD-${orden} ya está disponible.`;
        default:
            return '';
    }
}

/** Recordatorio interno al negocio (correo + WhatsApp Evolution). */
export function textoRecordatorioNegocio(ctx: ContextoPlantilla & { tipoItem?: string; estado?: string }): string {
    const orden = String(ctx.numeroOrden);
    const tipo = ctx.tipoItem || ctx.descripcionLinea || 'pedido';
    const fecha = ctx.fechaEntrega || 'fecha próxima';
    const cliente = ctx.nombreCliente.trim() || 'cliente';
    return [
        `Recordatorio de entrega (en 2 días)`,
        `Orden: ORD-${orden}`,
        `Cliente: ${cliente}`,
        `Línea: ${tipo}`,
        `Estado: ${ctx.estado || '—'}`,
        `Fecha de entrega: ${fecha}`,
        `Descripción: ${ctx.descripcionLinea || '—'}`,
    ].join('\n');
}

export function htmlRecordatorioNegocio(ctx: ContextoPlantilla & { tipoItem?: string; estado?: string }): string {
    const orden = formatearNumeroOrden(ctx.numeroOrden);
    const tipo = ctx.tipoItem || ctx.descripcionLinea || 'pedido';
    const fecha = ctx.fechaEntrega || 'fecha próxima';
    const cliente = ctx.nombreCliente.trim() || 'cliente';

    const contenido = `
        <p style="margin:0 0 16px;font-size:15px;color:${COLOR.grisMarca};">
            Hay una línea de pedido con fecha de entrega programada para el
            <strong style="color:${COLOR.rojoMarca};">${escapeHtml(fecha)}</strong>.
        </p>
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:${COLOR.grisClaro};border:1px solid ${COLOR.borde};border-radius:6px;">
            ${filaClaveValor('Orden', orden)}
            ${filaClaveValor('Cliente', cliente)}
            ${filaClaveValor('Tipo / línea', tipo)}
            ${filaClaveValor('Estado actual', ctx.estado || '—')}
            ${filaClaveValor('Descripción', ctx.descripcionLinea || '—')}
        </table>
    `;

    return envolverCorreoMarca({
        etiqueta: 'AVISO INTERNO DEL TALLER',
        titulo: 'Recordatorio de entrega (en 2 días)',
        contenidoHtml: contenido,
        pieNota: 'Aviso automático generado por el sistema interno de Trajes El Buen Vestir.',
    });
}

export function textoOrdenPedidoCliente(ctx: ContextoOrdenCorreo): string {
    const orden = formatearNumeroOrden(ctx.numeroOrden);
    const nombre = ctx.nombreCliente.trim() || 'cliente';
    const accion = ctx.esActualizacion
        ? `Le informamos que su orden de pedido ${orden} ha sido actualizada.`
        : `Gracias por su preferencia. Adjuntamos el comprobante de su orden de pedido ${orden}.`;

    const lineas = ctx.detalles.map((d) => {
        const sub = (d.cantidad * d.precioUnitario).toFixed(2);
        return `- ${d.cantidad}x ${d.descripcion} ($${sub})${d.fechaEntrega ? ` — Entrega: ${d.fechaEntrega}` : ''}`;
    });

    return [
        `Estimado/a ${nombre},`,
        '',
        accion,
        '',
        ...lineas,
        '',
        `Subtotal: $${dinero(ctx.subtotal)}`,
        `Abono: $${dinero(ctx.abono)}`,
        `Saldo pendiente: $${dinero(ctx.saldo)}`,
        '',
        'Adjunto encontrará el PDF con el detalle completo de su orden.',
        'Trajes El Buen Vestir — Quito, Ecuador',
    ].join('\n');
}

export function htmlOrdenPedidoCliente(ctx: ContextoOrdenCorreo): string {
    const orden = formatearNumeroOrden(ctx.numeroOrden);
    const nombre = ctx.nombreCliente.trim() || 'cliente';
    const titulo = ctx.esActualizacion
        ? `Actualización de tu Orden ${orden}`
        : `Confirmación de tu Orden ${orden}`;
    const intro = ctx.esActualizacion
        ? `Hola <strong>${escapeHtml(nombre)}</strong>, te informamos que tu orden de pedido <strong>${escapeHtml(orden)}</strong> fue actualizada. Adjuntamos el nuevo comprobante en PDF con el detalle vigente.`
        : `Hola <strong>${escapeHtml(nombre)}</strong>, gracias por confiar en <strong>Trajes El Buen Vestir</strong>. Hemos registrado tu orden de pedido <strong>${escapeHtml(orden)}</strong> y adjuntamos tu comprobante en PDF.`;

    const filasTabla = ctx.detalles.map((item, idx) => {
        const bg = idx % 2 === 1 ? COLOR.plomoSuave : '#FFFFFF';
        const sub = dinero(item.cantidad * item.precioUnitario);
        return `
            <tr style="background:${bg};">
                <td style="padding:10px 8px;border-bottom:1px solid ${COLOR.borde};font-size:13px;color:${COLOR.grisMarca};">
                    <strong>${escapeHtml(item.descripcion)}</strong>
                    ${item.tipoItem ? `<div style="font-size:11px;color:${COLOR.textoSuave};margin-top:2px;">${escapeHtml(item.tipoItem)}${item.estado ? ` · ${escapeHtml(item.estado)}` : ''}</div>` : ''}
                </td>
                <td align="center" style="padding:10px 6px;border-bottom:1px solid ${COLOR.borde};font-size:13px;color:${COLOR.grisMarca};">${item.cantidad}</td>
                <td align="center" style="padding:10px 6px;border-bottom:1px solid ${COLOR.borde};font-size:12px;color:${COLOR.textoSuave};">${escapeHtml(item.fechaEntrega || '—')}</td>
                <td align="right" style="padding:10px 8px;border-bottom:1px solid ${COLOR.borde};font-size:13px;color:${COLOR.negro};font-weight:600;">$${sub}</td>
            </tr>
        `;
    }).join('');

    const contenido = `
        <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:${COLOR.grisMarca};">${intro}</p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;margin:0 0 18px;border:1px solid ${COLOR.borde};">
            <thead>
                <tr style="background:${COLOR.negro};color:#FFFFFF;">
                    <th align="left" style="padding:10px 8px;font-size:12px;letter-spacing:0.4px;text-transform:uppercase;">Detalle</th>
                    <th align="center" style="padding:10px 6px;font-size:12px;letter-spacing:0.4px;text-transform:uppercase;">Cant.</th>
                    <th align="center" style="padding:10px 6px;font-size:12px;letter-spacing:0.4px;text-transform:uppercase;">Entrega</th>
                    <th align="right" style="padding:10px 8px;font-size:12px;letter-spacing:0.4px;text-transform:uppercase;">Subtotal</th>
                </tr>
            </thead>
            <tbody>
                ${filasTabla}
            </tbody>
        </table>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:${COLOR.grisClaro};border:1px solid ${COLOR.borde};border-radius:6px;margin-bottom:18px;">
            <tr>
                <td style="padding:10px 14px;font-size:14px;color:${COLOR.grisMarca};">Subtotal</td>
                <td align="right" style="padding:10px 14px;font-size:14px;color:${COLOR.negro};font-weight:600;">$${dinero(ctx.subtotal)}</td>
            </tr>
            <tr>
                <td style="padding:8px 14px;font-size:14px;color:${COLOR.grisMarca};border-top:1px solid ${COLOR.borde};">Abono registrado</td>
                <td align="right" style="padding:8px 14px;font-size:14px;color:${COLOR.grisMarca};border-top:1px solid ${COLOR.borde};">-$${dinero(ctx.abono)}</td>
            </tr>
            <tr>
                <td style="padding:12px 14px;font-size:15px;font-weight:700;color:${COLOR.negro};border-top:2px solid ${COLOR.negro};">Saldo pendiente</td>
                <td align="right" style="padding:12px 14px;font-size:16px;font-weight:700;color:${COLOR.rojoMarca};border-top:2px solid ${COLOR.negro};">$${dinero(ctx.saldo)}</td>
            </tr>
        </table>

        <p style="margin:0;font-size:13px;line-height:1.6;color:${COLOR.textoSuave};">
            Este comprobante es de carácter interno y no tiene validez tributaria. Si tienes alguna consulta sobre tu confección o fecha de entrega, contáctanos respondiendo a este correo.
        </p>
    `;

    return envolverCorreoMarca({
        etiqueta: ctx.esActualizacion ? 'ORDEN ACTUALIZADA' : 'ORDEN DE PEDIDO',
        titulo,
        contenidoHtml: contenido,
    });
}

export function htmlListoParaPruebaCliente(ctx: ContextoPlantilla): string {
    const orden = formatearNumeroOrden(ctx.numeroOrden);
    const nombre = ctx.nombreCliente.trim() || 'cliente';

    const contenido = `
        <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:${COLOR.grisMarca};">
            Hola <strong>${escapeHtml(nombre)}</strong>, te informamos con gusto que tu prenda del pedido
            <strong>${escapeHtml(orden)}</strong> ya está <strong style="color:${COLOR.rojoMarca};">lista para prueba</strong>.
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:${COLOR.grisClaro};border:1px solid ${COLOR.borde};border-radius:6px;margin-bottom:18px;">
            ${filaClaveValor('Orden de pedido', orden)}
            ${ctx.descripcionLinea ? filaClaveValor('Prenda / detalle', ctx.descripcionLinea) : ''}
            ${ctx.fechaEntrega ? filaClaveValor('Fecha estimada de entrega', ctx.fechaEntrega) : ''}
            ${filaClaveValor('Estado actual', 'Listo para Prueba', COLOR.rojoMarca)}
        </table>

        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${COLOR.grisMarca};">
            Puedes acercarte a nuestro taller para realizar la prueba y los ajustes finales de tu confección.
        </p>

        <p style="margin:0;font-size:13px;line-height:1.6;color:${COLOR.textoSuave};">
            Si deseas coordinar tu horario de visita, responde a este correo o escríbenos por WhatsApp. ¡Te esperamos!
        </p>
    `;

    return envolverCorreoMarca({
        etiqueta: 'AVISO DE CONFECCIÓN',
        titulo: `Tu prenda está lista para prueba (${orden})`,
        contenidoHtml: contenido,
    });
}

export function htmlPedidoTerminadoCliente(ctx: ContextoPlantilla): string {
    const orden = formatearNumeroOrden(ctx.numeroOrden);
    const nombre = ctx.nombreCliente.trim() || 'cliente';

    const contenido = `
        <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:${COLOR.grisMarca};">
            Hola <strong>${escapeHtml(nombre)}</strong>, nos alegra informarte que tu pedido
            <strong>${escapeHtml(orden)}</strong> se encuentra <strong style="color:${COLOR.rojoMarca};">totalmente terminado y listo para retirar</strong>.
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:${COLOR.grisClaro};border:1px solid ${COLOR.borde};border-radius:6px;margin-bottom:18px;">
            ${filaClaveValor('Orden de pedido', orden)}
            ${filaClaveValor('Estado del pedido', 'Listo para retirar', COLOR.rojoMarca)}
        </table>

        <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:${COLOR.grisMarca};">
            Puedes acercarte a nuestro taller en horario de atención para retirar tu pedido completo.
        </p>

        <p style="margin:0;font-size:13px;line-height:1.6;color:${COLOR.textoSuave};">
            Gracias por confiar en <strong>Trajes El Buen Vestir</strong>. Si deseas coordinar tu retiro, responde a este correo o escríbenos por WhatsApp.
        </p>
    `;

    return envolverCorreoMarca({
        etiqueta: 'PEDIDO LISTO PARA RETIRAR',
        titulo: `Tu pedido ${orden} está listo para retirar`,
        contenidoHtml: contenido,
    });
}

export function textoFacturaCliente(ctx: ContextoFacturaCorreo): string {
    const nombre = ctx.nombreCliente.trim() || 'cliente';
    const adjuntosTexto = ctx.incluyeXml
        ? 'Adjuntamos el RIDE (PDF) y el comprobante electrónico autorizado en formato XML.'
        : 'Adjuntamos el RIDE (PDF) de su factura electrónica.';

    return [
        `Estimado/a ${nombre},`,
        '',
        `Le enviamos su factura electrónica emitida por Trajes El Buen Vestir.`,
        '',
        `Factura No.: ${ctx.numeroComprobante}`,
        `Fecha de emisión: ${ctx.fechaEmision}`,
        `Valor total: $${dinero(ctx.total)} USD`,
        `Clave de acceso / Autorización SRI: ${ctx.claveAcceso}`,
        '',
        adjuntosTexto,
        '',
        'Gracias por su compra.',
        'Trajes El Buen Vestir — Quito, Ecuador',
    ].join('\n');
}

export function htmlFacturaCliente(ctx: ContextoFacturaCorreo): string {
    const nombre = ctx.nombreCliente.trim() || 'cliente';
    const notaAdjuntos = ctx.incluyeXml
        ? 'En los archivos adjuntos encontrarás el <strong>RIDE (PDF)</strong> y el <strong>XML autorizado por el SRI</strong>, el cual constituye tu documento tributario legal.'
        : 'En los archivos adjuntos encontrarás el <strong>RIDE (PDF)</strong> de tu factura electrónica.';

    const contenido = `
        <p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:${COLOR.grisMarca};">
            Hola <strong>${escapeHtml(nombre)}</strong>, gracias por tu compra en <strong>Trajes El Buen Vestir</strong>.
            Tu factura electrónica ha sido autorizada por el SRI.
        </p>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;background:${COLOR.grisClaro};border:1px solid ${COLOR.borde};border-radius:6px;margin-bottom:18px;">
            ${filaClaveValor('Número de factura', ctx.numeroComprobante)}
            ${filaClaveValor('Fecha de emisión', ctx.fechaEmision)}
            ${filaClaveValor('Valor total', `$${dinero(ctx.total)} USD`, COLOR.rojoMarca)}
            <tr>
                <td colspan="2" style="padding:10px 14px;border-top:1px solid ${COLOR.borde};">
                    <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.5px;color:${COLOR.textoSuave};margin-bottom:4px;">Clave de acceso / Autorización SRI</div>
                    <div style="font-family:monospace;font-size:12px;word-break:break-all;color:${COLOR.negro};">${escapeHtml(ctx.claveAcceso)}</div>
                </td>
            </tr>
        </table>

        <p style="margin:0;font-size:13px;line-height:1.6;color:${COLOR.textoSuave};">
            ${notaAdjuntos}
        </p>
    `;

    return envolverCorreoMarca({
        etiqueta: 'COMPROBANTE ELECTRÓNICO SRI',
        titulo: `Factura Electrónica ${ctx.numeroComprobante}`,
        contenidoHtml: contenido,
    });
}

function envolverCorreoMarca(args: {
    etiqueta: string;
    titulo: string;
    contenidoHtml: string;
    pieNota?: string;
}): string {
    const pie = args.pieNota
        || 'Trajes El Buen Vestir · Sastrería & Confección a Medida · Quito, Ecuador';
    return `<!DOCTYPE html>
<html lang="es">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(args.titulo)}</title>
</head>
<body style="margin:0;padding:0;background-color:${COLOR.grisClaro};font-family:'Segoe UI',Arial,Helvetica,sans-serif;color:${COLOR.grisMarca};">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:${COLOR.grisClaro};padding:28px 12px;">
        <tr>
            <td align="center">
                <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background-color:#FFFFFF;border:1px solid ${COLOR.borde};border-radius:8px;overflow:hidden;">
                    <tr>
                        <td style="background-color:${COLOR.negro};padding:24px 28px;border-bottom:4px solid ${COLOR.rojoMarca};text-align:center;">
                            <div style="font-family:Georgia,'Times New Roman',serif;font-size:22px;font-weight:700;letter-spacing:1.2px;color:#FFFFFF;">
                                TRAJES EL BUEN VESTIR
                            </div>
                            <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#D8D2C8;margin-top:6px;">
                                Sastrería &amp; Confección a Medida
                            </div>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:28px 28px 24px;">
                            <div style="font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:${COLOR.vino};margin-bottom:6px;">
                                ${escapeHtml(args.etiqueta)}
                            </div>
                            <h1 style="margin:0 0 18px;font-family:Georgia,'Times New Roman',serif;font-size:22px;line-height:1.3;color:${COLOR.negro};">
                                ${escapeHtml(args.titulo)}
                            </h1>
                            ${args.contenidoHtml}
                        </td>
                    </tr>
                    <tr>
                        <td style="background-color:${COLOR.plomoSuave};padding:16px 28px;border-top:1px solid ${COLOR.borde};text-align:center;">
                            <div style="font-size:12px;color:${COLOR.textoSuave};line-height:1.5;">
                                ${escapeHtml(pie)}
                            </div>
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>`;
}

function filaClaveValor(clave: string, valor: string, colorValor = COLOR.negro): string {
    return `
        <tr>
            <td style="padding:9px 14px;font-size:13px;color:${COLOR.textoSuave};border-bottom:1px solid ${COLOR.borde};width:42%;">${escapeHtml(clave)}</td>
            <td align="right" style="padding:9px 14px;font-size:14px;font-weight:600;color:${colorValor};border-bottom:1px solid ${COLOR.borde};">${escapeHtml(valor)}</td>
        </tr>
    `;
}

export function formatearNumeroOrden(numero: string | number): string {
    const raw = String(numero).replace(/^ord-?/i, '').trim();
    if (/^\d+$/.test(raw)) {
        return `ORD-${raw.padStart(4, '0')}`;
    }
    return `ORD-${raw}`;
}

function dinero(valor: number): string {
    return Number.isFinite(valor) ? valor.toFixed(2) : '0.00';
}

function escapeHtml(valor: string): string {
    return valor
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
