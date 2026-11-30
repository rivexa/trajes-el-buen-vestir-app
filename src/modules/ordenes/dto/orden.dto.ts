import { Transform, Type } from 'class-transformer';
import { subtotalDetalles } from '../ordenes.dinero';
import {
    ESTADOS_DETALLE_ORDEN,
    TIPOS_ITEM_ORDEN,
    normalizarTipoItem,
} from '../ordenes.dominio';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsDateString,
    IsIn,
    IsInt,
    IsNotEmpty,
    IsNumber,
    IsOptional,
    IsString,
    IsUrl,
    IsUUID,
    MaxLength,
    Min,
    Validate,
    ValidateNested,
    ValidationArguments,
    ValidatorConstraint,
    ValidatorConstraintInterface,
} from 'class-validator';

function recortarTexto(value: unknown): unknown {
    return typeof value === 'string' ? value.trim() : value;
}

function recortarOpcional(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    const recortado = value.trim();
    return recortado === '' ? undefined : recortado;
}

@ValidatorConstraint({ name: 'abonoNoSuperaSubtotal', async: false })
export class AbonoNoSuperaSubtotal implements ValidatorConstraintInterface {
    validate(abono: number, args: ValidationArguments) {
        const orden = args.object as CreateOrdenDto;
        if (!Array.isArray(orden.detalles) || abono == null) return true;
        const lineas = orden.detalles
            .map((item) => ({
                cantidad: Number(item.cantidad),
                precio_unitario: Number(item.precio_unitario),
            }))
            .filter((item) => Number.isFinite(item.cantidad) && Number.isFinite(item.precio_unitario));
        return abono <= subtotalDetalles(lineas);
    }

    defaultMessage() {
        return 'El abono no puede ser mayor que el subtotal de la orden.';
    }
}

@ValidatorConstraint({ name: 'tipoItemOrden', async: false })
export class TipoItemOrdenValido implements ValidatorConstraintInterface {
    validate(valor: string) {
        return typeof valor === 'string' && normalizarTipoItem(valor) !== null;
    }

    defaultMessage() {
        return `El tipo de ítem debe ser uno de: ${TIPOS_ITEM_ORDEN.join(', ')}.`;
    }
}

export class OrdenDetalleDto {
    @Transform(({ value }) => {
        if (typeof value !== 'string') return value;
        return normalizarTipoItem(value.trim()) ?? value.trim();
    })
    @IsString()
    @IsNotEmpty({ message: 'El tipo de ítem es obligatorio.' })
    @Validate(TipoItemOrdenValido)
    tipo_item: string;

    @Transform(({ value }) => recortarTexto(value))
    @IsString()
    @IsNotEmpty({ message: 'La descripción es obligatoria.' })
    @MaxLength(200, { message: 'La descripción no puede superar los 200 caracteres.' })
    descripcion: string;

    @Type(() => Number)
    @IsInt({ message: 'La cantidad debe ser un número entero.' })
    @Min(1, { message: 'La cantidad debe ser al menos 1.' })
    cantidad: number;

    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El precio unitario no puede tener más de 2 decimales.' })
    @Min(0, { message: 'El precio unitario no puede ser negativo.' })
    precio_unitario: number;

    @Transform(({ value }) => recortarOpcional(value))
    @IsOptional()
    @IsIn([...ESTADOS_DETALLE_ORDEN], {
        message: `El estado de la línea debe ser uno de: ${ESTADOS_DETALLE_ORDEN.join(', ')}.`,
    })
    estado?: string;

    @Transform(({ value }) => recortarOpcional(value))
    @IsOptional()
    @IsDateString({}, { message: 'La fecha de entrega de la línea no es válida.' })
    fecha_entrega?: string;

    @Transform(({ value }) => recortarOpcional(value))
    @IsOptional()
    @IsUrl(
        { protocols: ['http', 'https'], require_protocol: true },
        { message: 'La imagen de referencia debe ser una URL http o https.' },
    )
    imagen_referencia_url?: string;
}

export class CreateOrdenDto {
    @IsUUID(undefined, { message: 'El cliente_id debe ser un UUID válido.' })
    cliente_id: string;

    /**
     * Atajo opcional: rellena `fecha_entrega` en líneas que no la traen.
     * La UX “aplicar a todas” debe vivir en el front; esto solo evita tedio parcial.
     */
    @Transform(({ value }) => recortarOpcional(value))
    @IsOptional()
    @IsDateString({}, { message: 'La fecha de entrega por defecto no es válida.' })
    fecha_entrega_default?: string;

    @Type(() => Number)
    @IsOptional()
    @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El abono no puede tener más de 2 decimales.' })
    @Min(0, { message: 'El abono no puede ser negativo.' })
    @Validate(AbonoNoSuperaSubtotal)
    abono?: number;

    @IsArray({ message: 'Los detalles deben enviarse en una lista.' })
    @ArrayMinSize(1, { message: 'La orden debe incluir al menos un detalle.' })
    @ArrayMaxSize(50, { message: 'La orden no puede tener más de 50 detalles.' })
    @ValidateNested({ each: true })
    @Type(() => OrdenDetalleDto)
    detalles: OrdenDetalleDto[];
}

export class ActualizarEstadoDetalleDto {
    @Transform(({ value }) => recortarTexto(value))
    @IsString()
    @IsNotEmpty({ message: 'El estado es obligatorio.' })
    @IsIn([...ESTADOS_DETALLE_ORDEN], {
        message: `El estado de la línea debe ser uno de: ${ESTADOS_DETALLE_ORDEN.join(', ')}.`,
    })
    estado: string;
}

export class RegistrarPagoDto {
    @Type(() => Number)
    @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El monto no puede tener más de 2 decimales.' })
    @Min(0.01, { message: 'El monto del pago debe ser mayor a 0.' })
    monto: number;

    @Transform(({ value }) => recortarOpcional(value))
    @IsOptional()
    @IsIn(['Efectivo', 'Transferencia', 'DeUna!', 'Tarjeta de Crédito', 'Tarjeta de Débito'], {
        message: 'El método de pago no es válido.',
    })
    metodo_pago?: string;

    @Transform(({ value }) => recortarOpcional(value))
    @IsOptional()
    @IsString()
    @MaxLength(200, { message: 'La nota no puede superar los 200 caracteres.' })
    nota?: string;
}
