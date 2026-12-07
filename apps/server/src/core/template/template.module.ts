import { Module } from '@nestjs/common';
import { TemplateController } from './template.controller';
import { TemplateService } from './services/template.service';
import { PageModule } from '../page/page.module';
import { AttachmentModule } from '../attachment/attachment.module';
import { TemplateAccessModule } from './template-access.module';

@Module({
  imports: [PageModule, AttachmentModule, TemplateAccessModule],
  controllers: [TemplateController],
  providers: [TemplateService],
  exports: [TemplateService],
})
export class TemplateModule {}
