import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { ErpActor } from './access/erp.guard';
import { erpAudit } from './audit';
import { CreateMemberDto, SettingsDto, UpdateMemberDto } from './erp.dto';
import { LmsGateway } from './lms/lms.gateway';

/** Members, company settings and the audit trail. */
@Injectable()
export class ErpCoreService {
  constructor(
    private readonly db: DatabaseService,
    private readonly lms: LmsGateway,
  ) {}

  listMembers() {
    return this.db.erpMember.findMany({
      orderBy: [{ isActive: 'desc' }, { email: 'asc' }],
    });
  }

  async addMember(dto: CreateMemberDto, actor: ErpActor) {
    const user = await this.lms.findAdminByEmail(dto.email);
    if (!user)
      throw new BadRequestException('No active LMS admin with that email');
    if (await this.db.erpMember.findUnique({ where: { lmsUserId: user.id } }))
      throw new ConflictException('Already an ERP member');
    return this.db.$transaction(async (tx) => {
      const m = await tx.erpMember.create({
        data: {
          lmsUserId: user.id,
          email: user.email,
          role: dto.role,
          extraPerms: dto.extraPerms ?? [],
        },
      });
      await erpAudit(tx, actor, {
        entity: 'member',
        entityId: m.id,
        action: 'create',
        after: m,
      });
      return m;
    });
  }

  updateMember(id: string, dto: UpdateMemberDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await tx.erpMember.findUnique({ where: { id } });
      if (!before) throw new NotFoundException('Member not found');
      if (
        before.lmsUserId === actor.lmsUserId &&
        (dto.isActive === false || (dto.role && dto.role !== before.role))
      )
        throw new BadRequestException(
          'You cannot change your own role or access',
        );
      const after = await tx.erpMember.update({ where: { id }, data: dto });
      await erpAudit(tx, actor, {
        entity: 'member',
        entityId: id,
        action: 'update',
        before,
        after,
      });
      return after;
    });
  }

  getSettings() {
    return this.db.erpSettings.upsert({
      where: { id: 1 },
      create: { id: 1 },
      update: {},
    });
  }

  async updateSettings(dto: SettingsDto, actor: ErpActor) {
    const before = await this.getSettings();
    return this.db.$transaction(async (tx) => {
      const after = await tx.erpSettings.update({
        where: { id: 1 },
        data: dto,
      });
      await erpAudit(tx, actor, {
        entity: 'settings',
        entityId: '1',
        action: 'update',
        before,
        after,
      });
      return after;
    });
  }

  async audit(q: { entity?: string; entityId?: string; page?: string }) {
    const where = {
      ...(q.entity ? { entity: q.entity } : {}),
      ...(q.entityId ? { entityId: q.entityId } : {}),
    };
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total] = await Promise.all([
      this.db.erpAuditEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * 50,
        take: 50,
      }),
      this.db.erpAuditEvent.count({ where }),
    ]);
    return { items, total, page, pageSize: 50 };
  }
}
