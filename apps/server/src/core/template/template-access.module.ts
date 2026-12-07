import { Module } from '@nestjs/common';
import { TemplateAccessService } from './services/template-access.service';

// Separate from TemplateModule so AttachmentModule can use it without a cycle
// (TemplateModule imports AttachmentModule).
@Module({
  providers: [TemplateAccessService],
  exports: [TemplateAccessService],
})
export class TemplateAccessModule {}
