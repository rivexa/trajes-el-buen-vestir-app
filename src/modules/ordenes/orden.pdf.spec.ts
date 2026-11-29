import { generarOrdenPdf } from './orden.pdf';

describe('generarOrdenPdf', () => {
    it('genera un PDF válido con el formato de orden de pedido', async () => {
        const buffer = await generarOrdenPdf({
            numeroOrden: 14,
            fechaCreacion: '2026-11-29T15:00:00.000Z',
            cliente: {
                nombres: 'Carlos',
                apellidos: 'Mendoza',
                cedulaRuc: '1710034065',
                telefono: '0991234567',
                correo: 'carlos@example.com',
            },
            subtotal: 250,
            abono: 100,
            saldo: 150,
            detalles: [
                {
                    tipo_item: 'Confección a Medida',
                    descripcion: 'Traje azul marino 3 piezas',
                    cantidad: 1,
                    precio_unitario: 250,
                    estado: 'Pendiente',
                    fecha_entrega: '2026-12-10',
                },
            ],
        });

        expect(Buffer.isBuffer(buffer)).toBe(true);
        expect(buffer.subarray(0, 4).toString('utf8')).toBe('%PDF');
        expect(buffer.length).toBeGreaterThan(500);
    });
});
