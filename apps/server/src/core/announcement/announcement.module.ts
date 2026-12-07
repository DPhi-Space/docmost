import { Module } from '@nestjs/common';
import { AnnouncementController } from './announcement.controller';
import { AnnouncementService } from './announcement.service';
import { AnnouncementRepo } from './announcement.repo';

@Module({
  controllers: [AnnouncementController],
  providers: [AnnouncementService, AnnouncementRepo],
})
export class AnnouncementModule {}
