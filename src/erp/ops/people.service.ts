import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ErpExpenseStatus as X, ErpRole, Prisma } from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { StorageService } from '../../common/storage/storage.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit, nextDocNumber, Tx } from '../audit';
import { toInt } from '../finance/gst';
import { LmsGateway } from '../lms/lms.gateway';
import {
  DecideDto,
  ExpenseDto,
  ReimburseDto,
  StaffAllocationsDto,
  StaffDto,
} from '../purchase/purchase.dto';

const PAGE = 50;
const day = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const RECEIPT_TYPES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};
export const RECEIPT_MAX = 5 * 1024 * 1024;

/** Staff (the business payroll) and their expense claims. */
@Injectable()
export class PeopleService {
  constructor(
    private readonly db: DatabaseService,
    private readonly lms: LmsGateway,
    private readonly storage: StorageService,
  ) {}

  // ---------- staff ----------
  listStaff(q: { active?: string; search?: string }) {
    return this.db.erpStaff.findMany({
      where: {
        ...(q.active === 'all' ? {} : { isActive: q.active !== 'false' }),
        ...(q.search
          ? { name: { contains: q.search, mode: 'insensitive' } }
          : {}),
      },
      include: { _count: { select: { events: true } } },
      orderBy: { name: 'asc' },
    });
  }

  async getStaff(id: string) {
    const s = await this.db.erpStaff.findUnique({
      where: { id },
      include: {
        allocations: {
          include: { erpSchool: { select: { id: true, name: true } } },
        },
        events: {
          include: {
            event: {
              select: {
                id: true,
                code: true,
                name: true,
                startDate: true,
                status: true,
              },
            },
          },
        },
      },
    });
    if (!s) throw new NotFoundException('Staff member not found');
    // LMS-linked teachers: their school split comes from LMS working days.
    const lmsSchools = s.lmsTeacherUserId
      ? (await this.lms.listTeacherAssignments()).filter(
          (a) => a.teacherUserId === s.lmsTeacherUserId,
        )
      : [];
    const erpSchools = lmsSchools.length
      ? await this.db.erpSchool.findMany({
          where: { lmsSchoolId: { in: lmsSchools.map((a) => a.schoolId) } },
          select: { id: true, name: true, lmsSchoolId: true },
        })
      : [];
    return {
      ...s,
      lmsSchools: lmsSchools.map((a) => ({
        ...a,
        erpSchool: erpSchools.find((e) => e.lmsSchoolId === a.schoolId) ?? null,
      })),
    };
  }

  /** LMS teachers for the "link to LMS" picker (the LMS stays the source of truth for them). */
  async lmsTeachers() {
    const [rows, linked] = await Promise.all([
      this.lms.listTeacherAssignments(),
      this.db.erpStaff.findMany({
        where: { lmsTeacherUserId: { not: null } },
        select: { lmsTeacherUserId: true, id: true },
      }),
    ]);
    const m = new Map<
      number,
      {
        teacherUserId: number;
        name: string | null;
        email: string;
        schools: number;
        staffId: string | null;
      }
    >();
    for (const r of rows) {
      const t = m.get(r.teacherUserId) ?? {
        teacherUserId: r.teacherUserId,
        name: r.name,
        email: r.email,
        schools: 0,
        staffId:
          linked.find((l) => l.lmsTeacherUserId === r.teacherUserId)?.id ??
          null,
      };
      t.schools += 1;
      m.set(r.teacherUserId, t);
    }
    return [...m.values()].sort((a, b) =>
      (a.name ?? a.email).localeCompare(b.name ?? b.email),
    );
  }

  private staffData(dto: StaffDto) {
    return {
      name: dto.name,
      contactEmail: dto.contactEmail?.trim().toLowerCase() || null,
      contactPhone: dto.contactPhone?.trim() || null,
      designation: dto.designation ?? null,
      department: dto.department ?? null,
      lmsTeacherUserId: dto.lmsTeacherUserId ?? null,
      ...(dto.monthlyCost !== undefined
        ? { monthlyCost: String(dto.monthlyCost) }
        : {}),
      joinedOn: dto.joinedOn ? day(dto.joinedOn) : null,
      ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
    };
  }

  private async checkTeacher(id?: number | null) {
    if (
      id &&
      !(await this.lms.listTeacherAssignments()).some(
        (a) => a.teacherUserId === id,
      )
    )
      throw new BadRequestException(
        'That LMS teacher has no school assignments (or does not exist)',
      );
  }

  async createStaff(dto: StaffDto, actor: ErpActor) {
    await this.checkTeacher(dto.lmsTeacherUserId);
    try {
      return await this.db.$transaction(async (tx) => {
        const s = await tx.erpStaff.create({ data: this.staffData(dto) });
        await erpAudit(tx, actor, {
          entity: 'staff',
          entityId: s.id,
          action: 'create',
          after: s,
        });
        return s;
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ConflictException(
          'That LMS teacher is already linked to another staff member',
        );
      throw e;
    }
  }

  async updateStaff(id: string, dto: StaffDto, actor: ErpActor) {
    await this.checkTeacher(dto.lmsTeacherUserId);
    try {
      return await this.db.$transaction(async (tx) => {
        const before = await tx.erpStaff.findUnique({ where: { id } });
        if (!before) throw new NotFoundException('Staff member not found');
        const after = await tx.erpStaff.update({
          where: { id },
          data: this.staffData(dto),
        });
        await erpAudit(tx, actor, {
          entity: 'staff',
          entityId: id,
          action: 'update',
          before,
          after,
        });
        return after;
      });
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      )
        throw new ConflictException(
          'That LMS teacher is already linked to another staff member',
        );
      throw e;
    }
  }

  async setAllocations(id: string, dto: StaffAllocationsDto, actor: ErpActor) {
    const total = dto.allocations.reduce(
      (s, a) => s + toInt(String(a.percent)),
      0,
    );
    if (total > 10000)
      throw new BadRequestException('Allocations add up to more than 100%');
    const ids = dto.allocations.map((a) => a.erpSchoolId);
    if (new Set(ids).size !== ids.length)
      throw new BadRequestException('A school is listed twice');
    return this.db.$transaction(async (tx) => {
      const s = await tx.erpStaff.findUnique({
        where: { id },
        include: { allocations: true },
      });
      if (!s) throw new NotFoundException('Staff member not found');
      await tx.erpStaffAllocation.deleteMany({ where: { staffId: id } });
      await tx.erpStaffAllocation.createMany({
        data: dto.allocations.map((a) => ({
          staffId: id,
          erpSchoolId: a.erpSchoolId,
          percent: String(a.percent),
        })),
      });
      await erpAudit(tx, actor, {
        entity: 'staff',
        entityId: id,
        action: 'set-allocations',
        before: s.allocations,
        after: dto.allocations,
      });
      return { ok: true };
    });
  }

  // ---------- expenses ----------
  private canSeeAll = (a: ErpActor) =>
    a.perms.includes('expenses.approve') || a.perms.includes('finance.view');

  async listExpenses(
    q: {
      status?: string;
      eventId?: string;
      erpSchoolId?: string;
      staffId?: string;
      page?: string;
    },
    actor: ErpActor,
  ) {
    const where: Prisma.ErpExpenseWhereInput = {
      ...(q.status ? { status: q.status as X } : {}),
      ...(q.eventId ? { eventId: q.eventId } : {}),
      ...(q.erpSchoolId ? { erpSchoolId: q.erpSchoolId } : {}),
      ...(q.staffId ? { staffId: q.staffId } : {}),
      ...(this.canSeeAll(actor) ? {} : { submitterLmsUserId: actor.lmsUserId }),
    };
    const page = Math.max(1, Number(q.page) || 1);
    const [items, total, sums] = await Promise.all([
      this.db.erpExpense.findMany({
        where,
        include: {
          staff: { select: { id: true, name: true } },
          erpSchool: { select: { id: true, name: true } },
          event: { select: { id: true, code: true, name: true } },
          vendor: { select: { id: true, name: true } },
        },
        orderBy: [{ spentOn: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * PAGE,
        take: PAGE,
      }),
      this.db.erpExpense.count({ where }),
      this.db.erpExpense.groupBy({
        by: ['status'],
        where,
        _sum: { amount: true },
        _count: true,
      }),
    ]);
    return {
      items,
      total,
      page,
      pageSize: PAGE,
      byStatus: Object.fromEntries(
        sums.map((s) => [
          s.status,
          { count: s._count, amount: s._sum.amount?.toString() ?? '0' },
        ]),
      ),
    };
  }

  private async load(tx: Tx, id: string) {
    const e = await tx.erpExpense.findUnique({ where: { id } });
    if (!e) throw new NotFoundException('Expense not found');
    return e;
  }

  private async checkLinks(tx: Tx, dto: ExpenseDto) {
    if (toInt(String(dto.gstAmount ?? 0)) > toInt(String(dto.amount)))
      throw new BadRequestException('GST cannot exceed the amount');
    if (dto.paidByStaff && !dto.staffId)
      throw new BadRequestException(
        'Say which staff member paid, to reimburse them',
      );
    const [s, sc, ev, v] = await Promise.all([
      dto.staffId ? tx.erpStaff.count({ where: { id: dto.staffId } }) : 1,
      dto.erpSchoolId
        ? tx.erpSchool.count({ where: { id: dto.erpSchoolId } })
        : 1,
      dto.eventId ? tx.erpEvent.count({ where: { id: dto.eventId } }) : 1,
      dto.vendorId ? tx.erpVendor.count({ where: { id: dto.vendorId } }) : 1,
    ]);
    if (!s || !sc || !ev || !v)
      throw new NotFoundException(
        'A linked staff member, school, event or vendor was not found',
      );
  }

  private expenseData(dto: ExpenseDto) {
    return {
      category: dto.category,
      description: dto.description,
      spentOn: day(dto.spentOn),
      amount: String(dto.amount),
      gstAmount: String(dto.gstAmount ?? 0),
      paidByStaff: !!dto.paidByStaff,
      staffId: dto.staffId ?? null,
      erpSchoolId: dto.erpSchoolId ?? null,
      eventId: dto.eventId ?? null,
      vendorId: dto.vendorId ?? null,
    };
  }

  createExpense(dto: ExpenseDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      await this.checkLinks(tx, dto);
      const e = await tx.erpExpense.create({
        data: {
          ...this.expenseData(dto),
          number: await nextDocNumber(tx, 'EXP', day(dto.spentOn)),
          submitterLmsUserId: actor.lmsUserId,
          submitterEmail: actor.email,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'expense',
        entityId: e.id,
        action: 'submit',
        after: e,
      });
      return e;
    });
  }

  private assertEditable(
    e: { status: X; submitterLmsUserId: number },
    actor: ErpActor,
  ) {
    if (e.status !== X.SUBMITTED)
      throw new BadRequestException(
        'Only expenses awaiting a decision can be changed',
      );
    if (
      e.submitterLmsUserId !== actor.lmsUserId &&
      !actor.perms.includes('expenses.approve')
    )
      throw new ForbiddenException(
        'Only the person who submitted it (or an approver) can change it',
      );
  }

  updateExpense(id: string, dto: ExpenseDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await this.load(tx, id);
      this.assertEditable(before, actor);
      await this.checkLinks(tx, dto);
      const after = await tx.erpExpense.update({
        where: { id },
        data: this.expenseData(dto),
      });
      await erpAudit(tx, actor, {
        entity: 'expense',
        entityId: id,
        action: 'update',
        before,
        after,
      });
      return after;
    });
  }

  /** Approve or reject. You can't approve your own claim unless you're the owner. */
  decide(id: string, dto: DecideDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const e = await this.load(tx, id);
      if (e.status !== X.SUBMITTED)
        throw new BadRequestException('Already decided');
      if (
        e.submitterLmsUserId === actor.lmsUserId &&
        actor.role !== ErpRole.OWNER
      )
        throw new ForbiddenException(
          'Someone else has to approve your own expense',
        );
      if (dto.decision === 'REJECT' && !dto.reason?.trim())
        throw new BadRequestException('Give a reason for rejecting');
      const after = await tx.erpExpense.update({
        where: { id },
        data: {
          status: dto.decision === 'APPROVE' ? X.APPROVED : X.REJECTED,
          approverLmsUserId: actor.lmsUserId,
          decidedAt: new Date(),
          rejectReason: dto.decision === 'REJECT' ? dto.reason : null,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'expense',
        entityId: id,
        action: dto.decision.toLowerCase(),
        reason: dto.reason,
        before: e,
        after,
      });
      return after;
    });
  }

  reimburse(id: string, dto: ReimburseDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const e = await this.load(tx, id);
      if (e.status !== X.APPROVED)
        throw new BadRequestException(
          'Only approved expenses can be reimbursed',
        );
      if (!e.paidByStaff)
        throw new BadRequestException(
          'The company paid this one directly; nothing to reimburse',
        );
      const after = await tx.erpExpense.update({
        where: { id },
        data: {
          status: X.REIMBURSED,
          reimbursedOn: day(dto.reimbursedOn),
          reimbursementRef: dto.reference ?? null,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'expense',
        entityId: id,
        action: 'reimburse',
        before: e,
        after,
      });
      return after;
    });
  }

  async attachReceipt(
    id: string,
    file: { buffer: Buffer; mimetype: string; size: number } | undefined,
    actor: ErpActor,
  ) {
    if (!file) throw new BadRequestException('Attach a file');
    const ext = RECEIPT_TYPES[file.mimetype];
    if (!ext)
      throw new BadRequestException('Receipts can be JPG, PNG, WEBP or PDF');
    if (file.size > RECEIPT_MAX)
      throw new BadRequestException('Receipt is larger than 5 MB');
    const e = await this.load(this.db, id);
    this.assertEditable(e, actor);
    const key = `erp/receipts/${e.id}-${Date.now()}.${ext}`;
    await this.storage.uploadBuffer(key, file.buffer, file.mimetype);
    return this.db.$transaction(async (tx) => {
      const after = await tx.erpExpense.update({
        where: { id },
        data: { receiptKey: key, receiptType: file.mimetype },
      });
      await erpAudit(tx, actor, {
        entity: 'expense',
        entityId: id,
        action: 'receipt',
        after: { receiptKey: key },
      });
      return after;
    });
  }

  async receipt(id: string, actor: ErpActor) {
    const e = await this.load(this.db, id);
    if (!this.canSeeAll(actor) && e.submitterLmsUserId !== actor.lmsUserId)
      throw new ForbiddenException();
    if (!e.receiptKey) throw new NotFoundException('No receipt attached');
    const obj = await this.storage.getObject(e.receiptKey);
    return {
      body: obj.body,
      contentType:
        e.receiptType ?? obj.contentType ?? 'application/octet-stream',
    };
  }
}
