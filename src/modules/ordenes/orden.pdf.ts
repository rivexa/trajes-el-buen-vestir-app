import PDFDocument from 'pdfkit';
import { formatearNumeroOrden } from '../mensajeria/mensajeria.templates';

export interface OrdenPdfDetalle {
    descripcion: string;
    tipo_item?: string | null;
    cantidad: number;
    precio_unitario: number;
    estado?: string | null;
    fecha_entrega?: string | null;
}

export interface OrdenPdfModelo {
    numeroOrden: string | number;
    fechaCreacion?: string | null;
    cliente: {
        nombres: string;
        apellidos?: string | null;
        cedulaRuc?: string | null;
        telefono?: string | null;
        correo?: string | null;
    };
    subtotal: number;
    abono: number;
    saldo: number;
    detalles: OrdenPdfDetalle[];
}

const EMPRESA = {
    nombreComercial: 'Trajes El Buen Vestir',
    razonSocial: 'SARMIENTO CAILLAGUA NESTOR DAVID',
    ruc: '1753329182001',
    dirMatriz: 'Quito, Ecuador',
};

function moneda(valor: number): string {
    const n = Number(valor);
    return Number.isFinite(n) ? n.toFixed(2) : '0.00';
}

function fechaLegible(valor?: string | null): string {
    if (!valor) return '—';
    const iso = String(valor).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
        const [y, m, d] = iso.split('-');
        return `${d}/${m}/${y}`;
    }
    return String(valor);
}

/**
 * Genera el PDF de la orden de pedido con el mismo estilo A4 de `ride.pdf.ts`.
 */
export function generarOrdenPdf(orden: OrdenPdfModelo): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 40 });
        const chunks: Buffer[] = [];

        doc.on('data', (chunk: Buffer) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);

        const izquierda = 40;
        const ancho = 515;
        const numeroFormateado = formatearNumeroOrden(orden.numeroOrden);

        // Encabezado empresa (mismo estilo que RIDE)
        doc.fontSize(14).font('Helvetica-Bold').text(EMPRESA.nombreComercial, { align: 'center' });
        doc.moveDown(0.2);
        doc.fontSize(9).font('Helvetica').text(EMPRESA.razonSocial, { align: 'center' });
        doc.text(`RUC: ${EMPRESA.ruc}`, { align: 'center' });
        doc.text(EMPRESA.dirMatriz, { align: 'center' });
        doc.moveDown(0.6);

        // Título documento
        doc.font('Helvetica-Bold').fontSize(12).text('ORDEN DE PEDIDO', { align: 'center' });
        doc.font('Helvetica').fontSize(10);
        doc.text(`No. ${numeroFormateado}`, { align: 'center' });
        doc.text(`Fecha de emisión: ${fechaLegible(orden.fechaCreacion)}`, { align: 'center' });
        doc.moveDown(0.6);

        // Datos del cliente
        const nombreCompleto = `${orden.cliente.nombres ?? ''} ${orden.cliente.apellidos ?? ''}`.trim() || '—';
        doc.font('Helvetica-Bold').text('Cliente');
        doc.font('Helvetica');
        doc.text(`Nombre: ${nombreCompleto}`);
        if (orden.cliente.cedulaRuc) {
            doc.text(`Identificación: ${orden.cliente.cedulaRuc}`);
        }
        if (orden.cliente.telefono) {
            doc.text(`Teléfono: ${orden.cliente.telefono}`);
        }
        if (orden.cliente.correo) {
            doc.text(`Correo: ${orden.cliente.correo}`);
        }
        doc.moveDown(0.6);

        // Tabla de detalles
        const inicioTabla = doc.y;
        doc.font('Helvetica-Bold').fontSize(8);
        doc.text('Tipo', izquierda, inicioTabla, { width: 80 });
        doc.text('Descripción', izquierda + 82, inicioTabla, { width: 158 });
        doc.text('Entrega', izquierda + 242, inicioTabla, { width: 55 });
        doc.text('Estado', izquierda + 300, inicioTabla, { width: 65 });
        doc.text('Cant.', izquierda + 368, inicioTabla, { width: 32, align: 'right' });
        doc.text('P. Unit.', izquierda + 404, inicioTabla, { width: 50, align: 'right' });
        doc.text('Subtotal', izquierda + 458, inicioTabla, { width: 57, align: 'right' });
        doc.moveTo(izquierda, inicioTabla + 12).lineTo(izquierda + ancho, inicioTabla + 12).stroke();
        doc.y = inicioTabla + 18;

        doc.font('Helvetica').fontSize(8);
        for (const detalle of orden.detalles) {
            const y = doc.y;
            const subtotalLinea = Number(detalle.cantidad) * Number(detalle.precio_unitario);
            const descAltura = doc.heightOfString(detalle.descripcion || '—', { width: 158 });
            const tipoAltura = doc.heightOfString(detalle.tipo_item || '—', { width: 80 });
            const altoFila = Math.max(14, descAltura, tipoAltura) + 4;

            doc.text(detalle.tipo_item || '—', izquierda, y, { width: 80 });
            doc.text(detalle.descripcion || '—', izquierda + 82, y, { width: 158 });
            doc.text(fechaLegible(detalle.fecha_entrega), izquierda + 242, y, { width: 55 });
            doc.text(detalle.estado || '—', izquierda + 300, y, { width: 65 });
            doc.text(String(detalle.cantidad), izquierda + 368, y, { width: 32, align: 'right' });
            doc.text(moneda(detalle.precio_unitario), izquierda + 404, y, { width: 50, align: 'right' });
            doc.text(moneda(subtotalLinea), izquierda + 458, y, { width: 57, align: 'right' });
            doc.y = y + altoFila;
        }

        doc.moveDown(0.5);
        doc.moveTo(izquierda, doc.y).lineTo(izquierda + ancho, doc.y).stroke();
        doc.moveDown(0.5);

        // Resumen financiero
        doc.fontSize(10).font('Helvetica');
        doc.text(`Subtotal: $${moneda(orden.subtotal)}`, { align: 'right' });
        doc.text(`Abono: -$${moneda(orden.abono)}`, { align: 'right' });
        doc.font('Helvetica-Bold').text(`SALDO PENDIENTE: $${moneda(orden.saldo)} USD`, { align: 'right' });
        doc.moveDown(1.2);

        doc.font('Helvetica').fontSize(8).fillColor('#555555')
            .text('Gracias por confiar en nosotros. Este documento es un comprobante interno de orden de pedido y no tiene validez tributaria.', {
                align: 'center',
                width: ancho,
            });

        doc.end();
    });
}
