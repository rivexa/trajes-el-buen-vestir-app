import { Module } from '@nestjs/common';
import { FacturacionService } from './facturacion.service';
import { FacturacionController } from './facturacion.controller';
import { MensajeriaModule } from '../mensajeria/mensajeria.module';
import { SriModule } from '../sri/sri.module';

@Module({
    imports: [SriModule, MensajeriaModule],
    providers: [FacturacionService],
    controllers: [FacturacionController],
})
export class FacturacionModule { }
