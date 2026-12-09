import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit } from '../audit';
import { LmsGateway } from './lms.gateway';
import { stateCodeFor } from '../finance/gst';

const ERP_FIELDS = [
  'gstin',
  'billingName',
  'billingAddress',
  'billingEmail',
  'billingPhone',
  'pan',
  'stateCode',
  'paymentTermsDays',
  'notes',
] as const;
export type ErpSchoolPatch = Partial<
  Record<(typeof ERP_FIELDS)[number], string | number | null>
>;

@Injectable()
export class ErpSchoolsService {
  private readonly log = new Logger(ErpSchoolsService.name);
  constructor(
    private readonly db: DatabaseService,
    private readonly lms: LmsGateway,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async cronSync() {
    try {
      await this.sync();
    } catch (e) {
      this.log.error(`LMS school sync failed: ${(e as Error).message}`);
    }
  }

  /** Pull every LMS school into ErpSchool. LMS fields are overwritten; ERP fields untouched. */
  async sync() {
    const schools = await this.lms.listSchools();
    const now = new Date();
    // ponytail: one upsert per school; batch with createMany/raw SQL if schools ever reach thousands.
    for (const s of schools) {
      const lmsData = {
        name: s.name,
        schoolCode: s.schoolCode,
        city: s.city,
        state: s.state,
        contactEmail: s.email,
        contactPhone: s.phone,
        principalName: s.principalName,
        studentCount: s.studentCount,
        teacherCount: s.teacherCount,
        adminContacts: s.admins as unknown as Prisma.InputJsonValue,
        lmsActive: s.isActive,
        lmsDeleted: s.deleted,
        syncedAt: now,
      };
      await this.db.erpSchool.upsert({
        where: { lmsSchoolId: s.id },
        create: {
          lmsSchoolId: s.id,
          billingName: s.name,
          stateCode: stateCodeFor(s.state),
          ...lmsData,
        },
        update: lmsData,
      });
    }
    // Schools hard-deleted in the LMS: keep the ERP row (it has invoices/stock), flag it.
    const gone = await this.db.erpSchool.updateMany({
      where: {
        lmsSchoolId: { notIn: schools.map((s) => s.id) },
        lmsDeleted: false,
      },
      data: { lmsDeleted: true, syncedAt: now },
    });
    return { synced: schools.length, markedDeleted: gone.count, at: now };
  }

  async list(search?: string) {
    if (!(await this.db.erpSchool.count())) await this.sync();
    return this.db.erpSchool.findMany({
      where: search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { schoolCode: { contains: search, mode: 'insensitive' } },
              { city: { contains: search, mode: 'insensitive' } },
            ],
          }
        : undefined,
      orderBy: [{ lmsDeleted: 'asc' }, { name: 'asc' }],
    });
  }

  async get(id: string) {
    const s = await this.db.erpSchool.findUnique({ where: { id } });
    if (!s) throw new NotFoundException('School not found');
    return s;
  }

  async update(id: string, patch: ErpSchoolPatch, actor: ErpActor) {
    const before = await this.get(id);
    const data = Object.fromEntries(
      ERP_FIELDS.filter((k) => patch[k] !== undefined).map((k) => [
        k,
        patch[k],
      ]),
    );
    return this.db.$transaction(async (tx) => {
      const after = await tx.erpSchool.update({ where: { id }, data });
      await erpAudit(tx, actor, {
        entity: 'school',
        entityId: id,
        action: 'update',
        before,
        after,
      });
      return after;
    });
  }
}
