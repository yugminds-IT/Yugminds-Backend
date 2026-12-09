import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ErpContractStatus as CS,
  ErpDocStatus,
  ErpInstalmentKind,
  ErpProductType,
} from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { ErpActor } from '../access/erp.guard';
import { erpAudit, Tx } from '../audit';
import { rupees, toInt } from '../finance/gst';
import { invoiceBalances } from '../sales/ledger';
import { SalesService } from '../sales/sales.service';
import { contractTotal, shrinkUnbilled } from './contract-math';
import { ContractDto, InstalmentDto, ReviseDto } from './contracts.dto';

const SKU = 'STEM-PROGRAM';
const date = (iso: string) => new Date(`${iso.slice(0, 10)}T00:00:00Z`);
const today = () =>
  new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`;

@Injectable()
export class ContractsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly sales: SalesService,
  ) {}

  private async load(tx: Tx, id: string) {
    const c = await tx.erpContract.findUnique({
      where: { id },
      include: {
        erpSchool: { select: { id: true, name: true, studentCount: true } },
        revisions: { orderBy: { createdAt: 'asc' } },
        instalments: { orderBy: { seq: 'asc' } },
      },
    });
    if (!c) throw new NotFoundException('Contract not found');
    return c;
  }

  /** Contract + instalment rows with their invoice state, and the money summary (paise → rupees). */
  private async view(tx: Tx, id: string) {
    const c = await this.load(tx, id);
    const ids = c.instalments
      .map((i) => i.invoiceId)
      .filter((x): x is string => !!x);
    const [docs, bal] = await Promise.all([
      tx.erpSalesDoc.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          number: true,
          status: true,
          dueDate: true,
          total: true,
        },
      }),
      invoiceBalances(tx, ids),
    ]);
    const t = today();
    let billed = 0,
      collected = 0,
      outstanding = 0,
      overdue = 0,
      billedBase = 0,
      scheduled = 0;
    const instalments = c.instalments.map((i) => {
      const amt = toInt(i.amount.toString());
      const d = docs.find((x) => x.id === i.invoiceId);
      const b = i.invoiceId ? bal.get(i.invoiceId) : undefined;
      const live = d && d.status !== ErpDocStatus.CANCELLED;
      let state = 'NOT_BILLED';
      if (d?.status === ErpDocStatus.CANCELLED) state = 'CANCELLED';
      else if (d?.status === ErpDocStatus.DRAFT) state = 'DRAFT';
      else if (d && b)
        state = b.balance <= 0 ? 'PAID' : b.paid > 0 ? 'PART_PAID' : 'ISSUED';
      scheduled += amt;
      if (live) billedBase += amt;
      if (live && d.status === ErpDocStatus.ISSUED && b) {
        billed += toInt(d.total.toString());
        collected += b.paid;
        outstanding += b.balance;
        if (
          b.balance > 0 &&
          d.dueDate &&
          d.dueDate.toISOString().slice(0, 10) < t
        )
          overdue += b.balance;
      }
      return {
        ...i,
        state,
        invoiceNumber: d?.number ?? null,
        invoiceStatus: d?.status ?? null,
        paid: b ? rupees(b.paid) : null,
        balance: b ? rupees(b.balance) : null,
      };
    });
    const total = contractTotal(
      c.agreedStudents,
      c.ratePerStudent.toString(),
      c.revisions.map((r) => ({
        deltaStudents: r.deltaStudents,
        ratePerStudent: r.ratePerStudent.toString(),
      })),
    );
    return {
      ...c,
      instalments,
      students:
        c.agreedStudents + c.revisions.reduce((s, r) => s + r.deltaStudents, 0),
      summary: {
        // Before GST. billed/collected/outstanding/overdue are GST-inclusive invoice amounts.
        contracted: rupees(total),
        toBill: rupees(total - billedBase),
        unscheduled: rupees(total - scheduled),
        billed: rupees(billed),
        collected: rupees(collected),
        outstanding: rupees(outstanding),
        overdue: rupees(overdue),
        lmsStudents: c.erpSchool.studentCount,
      },
    };
  }

  list(q: { erpSchoolId?: string; academicYear?: string; status?: CS }) {
    return this.db.$transaction(async (tx) => {
      const rows = await tx.erpContract.findMany({
        where: {
          erpSchoolId: q.erpSchoolId || undefined,
          academicYear: q.academicYear || undefined,
          status: q.status || undefined,
        },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
      return Promise.all(rows.map((r) => this.view(tx, r.id)));
    });
  }

  get(id: string) {
    return this.db.$transaction((tx) => this.view(tx, id));
  }

  private rows(dto: ContractDto) {
    const sched = dto.instalments.reduce(
      (s, i) => s + toInt(String(i.amount)),
      0,
    );
    const total = toInt(String(dto.agreedStudents * dto.ratePerStudent));
    if (sched > total)
      throw new BadRequestException(
        `Instalments add up to ${inr(sched)}, more than the contract ${inr(total)}`,
      );
    return dto.instalments.map((i, n) => ({
      seq: n + 1,
      label: i.label,
      dueDate: date(i.dueDate),
      amount: String(i.amount),
    }));
  }

  create(dto: ContractDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const school = await tx.erpSchool.findUnique({
        where: { id: dto.erpSchoolId },
      });
      if (!school) throw new NotFoundException('School not found');
      if (school.lmsDeleted)
        throw new BadRequestException('This school was removed from the LMS');
      const name = dto.name?.trim() || 'STEM Program';
      if (
        await tx.erpContract.count({
          where: {
            erpSchoolId: school.id,
            academicYear: dto.academicYear,
            name,
          },
        })
      )
        throw new ConflictException(
          `${school.name} already has "${name}" for ${dto.academicYear}`,
        );
      const c = await tx.erpContract.create({
        data: {
          erpSchoolId: school.id,
          academicYear: dto.academicYear,
          name,
          ratePerStudent: String(dto.ratePerStudent),
          agreedStudents: dto.agreedStudents,
          gstRate: String(dto.gstRate ?? 18),
          hsnSac: dto.hsnSac ?? '999293',
          startDate: dto.startDate ? date(dto.startDate) : null,
          endDate: dto.endDate ? date(dto.endDate) : null,
          notes: dto.notes ?? null,
          createdByLmsUserId: actor.lmsUserId,
          instalments: { createMany: { data: this.rows(dto) } },
        },
      });
      await erpAudit(tx, actor, {
        entity: 'contract',
        entityId: c.id,
        action: 'create',
        after: { ...c, instalments: this.rows(dto) },
      });
      return this.view(tx, c.id);
    });
  }

  /** Draft only: replaces terms and the whole schedule. */
  update(id: string, dto: ContractDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const before = await this.load(tx, id);
      if (before.status !== CS.DRAFT)
        throw new BadRequestException(
          'Only draft contracts can be edited — use a revision',
        );
      if (before.erpSchoolId !== dto.erpSchoolId)
        throw new BadRequestException('Cannot change the school');
      await tx.erpInstalment.deleteMany({ where: { contractId: id } });
      await tx.erpContract.update({
        where: { id },
        data: {
          academicYear: dto.academicYear,
          name: dto.name?.trim() || before.name,
          ratePerStudent: String(dto.ratePerStudent),
          agreedStudents: dto.agreedStudents,
          gstRate: String(dto.gstRate ?? 18),
          hsnSac: dto.hsnSac ?? '999293',
          startDate: dto.startDate ? date(dto.startDate) : null,
          endDate: dto.endDate ? date(dto.endDate) : null,
          notes: dto.notes ?? null,
          instalments: { createMany: { data: this.rows(dto) } },
        },
      });
      await erpAudit(tx, actor, {
        entity: 'contract',
        entityId: id,
        action: 'update',
        before,
        after: dto,
      });
      return this.view(tx, id);
    });
  }

  /** Schedule may be partial (balance is added as the school pays) but never exceeds the contract. */
  activate(id: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const v = await this.view(tx, id);
      if (v.status !== CS.DRAFT)
        throw new BadRequestException('Contract is not a draft');
      const sched = v.instalments.reduce(
        (s, i) => s + toInt(i.amount.toString()),
        0,
      );
      const total = toInt(v.summary.contracted);
      if (sched > total)
        throw new BadRequestException(
          `Instalments add up to ${inr(sched)}, more than the contract ${inr(total)}`,
        );
      await tx.erpContract.update({
        where: { id },
        data: { status: CS.ACTIVE },
      });
      await erpAudit(tx, actor, {
        entity: 'contract',
        entityId: id,
        action: 'activate',
      });
      return this.view(tx, id);
    });
  }

  revise(id: string, dto: ReviseDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const v = await this.view(tx, id);
      if (v.status !== CS.ACTIVE)
        throw new BadRequestException('Only active contracts can be revised');
      if (!dto.deltaStudents)
        throw new BadRequestException('Change in students cannot be 0');
      if (v.students + dto.deltaStudents < 1)
        throw new BadRequestException('Contract would have no students');
      const rate = String(dto.ratePerStudent ?? v.ratePerStudent.toString());
      const amount = Math.abs(dto.deltaStudents) * toInt(rate);
      if (dto.deltaStudents > 0) {
        if (!dto.dueDate)
          throw new BadRequestException(
            'Due date is required for added students',
          );
        await tx.erpInstalment.create({
          data: {
            contractId: id,
            seq: Math.max(0, ...v.instalments.map((i) => i.seq)) + 1,
            label: `Revision: +${dto.deltaStudents} students`,
            kind: ErpInstalmentKind.REVISION,
            dueDate: date(dto.dueDate),
            amount: rupees(amount),
          },
        });
      } else {
        const free = Math.min(
          amount,
          Math.max(0, toInt(v.summary.unscheduled)),
        );
        const cut = shrinkUnbilled(
          v.instalments.map((i) => ({
            id: i.id,
            amount: toInt(i.amount.toString()),
            billed: i.state !== 'NOT_BILLED' && i.state !== 'CANCELLED',
          })),
          amount - free,
        );
        if (!cut)
          throw new BadRequestException(
            'Not enough unbilled instalments to reduce — issue a credit note on the invoice instead',
          );
        for (const [iid, a] of cut)
          await tx.erpInstalment.update({
            where: { id: iid },
            data: { amount: rupees(a) },
          });
      }
      const rev = await tx.erpContractRevision.create({
        data: {
          contractId: id,
          deltaStudents: dto.deltaStudents,
          ratePerStudent: rate,
          note: dto.note ?? null,
          createdByLmsUserId: actor.lmsUserId,
        },
      });
      await erpAudit(tx, actor, {
        entity: 'contract',
        entityId: id,
        action: 'revise',
        after: rev,
      });
      return this.view(tx, id);
    });
  }

  /** Add one payment from the unscheduled balance of an active contract. */
  addInstalment(id: string, dto: InstalmentDto, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const v = await this.view(tx, id);
      if (v.status !== CS.ACTIVE)
        throw new BadRequestException(
          'Only active contracts take new payments',
        );
      const amt = toInt(String(dto.amount));
      if (amt > toInt(v.summary.unscheduled))
        throw new BadRequestException(
          `Only ${inr(toInt(v.summary.unscheduled))} is left unscheduled`,
        );
      const row = await tx.erpInstalment.create({
        data: {
          contractId: id,
          seq: Math.max(0, ...v.instalments.map((i) => i.seq)) + 1,
          label: dto.label,
          dueDate: date(dto.dueDate),
          amount: String(dto.amount),
        },
      });
      await erpAudit(tx, actor, {
        entity: 'contract',
        entityId: id,
        action: 'add-instalment',
        after: row,
      });
      return this.view(tx, id);
    });
  }

  /** Cancel a contract that has no issued invoices; unissued drafts are dropped. */
  cancel(id: string, reason: string, actor: ErpActor) {
    return this.db.$transaction(async (tx) => {
      const v = await this.view(tx, id);
      if (v.status === CS.CANCELLED)
        throw new BadRequestException('Already cancelled');
      if (v.instalments.some((i) => i.invoiceStatus === ErpDocStatus.ISSUED))
        throw new BadRequestException(
          'Invoices were issued — cancel them first, or leave the contract running',
        );
      for (const i of v.instalments.filter(
        (x) => x.invoiceStatus === ErpDocStatus.DRAFT,
      ))
        await tx.erpSalesDoc.delete({ where: { id: i.invoiceId! } });
      await tx.erpContract.update({
        where: { id },
        data: { status: CS.CANCELLED },
      });
      await erpAudit(tx, actor, {
        entity: 'contract',
        entityId: id,
        action: 'cancel',
        reason,
      });
      return this.view(tx, id);
    });
  }

  /** Draft invoice for one instalment; issue it from the normal invoice screen. */
  async generateInvoice(instalmentId: string, actor: ErpActor) {
    const inst = await this.db.erpInstalment.findUnique({
      where: { id: instalmentId },
      include: { contract: true },
    });
    if (!inst) throw new NotFoundException('Instalment not found');
    const c = inst.contract;
    if (c.status !== CS.ACTIVE)
      throw new BadRequestException('Activate the contract first');
    if (inst.invoiceId) {
      const d = await this.db.erpSalesDoc.findUnique({
        where: { id: inst.invoiceId },
        select: { status: true },
      });
      if (d && d.status !== ErpDocStatus.CANCELLED)
        throw new BadRequestException('Invoice already generated');
    }
    const product = await this.db.erpProduct.upsert({
      where: { sku: SKU },
      update: {},
      create: {
        sku: SKU,
        name: 'STEM Program (Coding, Robotics & AI)',
        type: ErpProductType.SERVICE,
        category: 'STEM',
        hsnSac: c.hsnSac,
        gstRate: c.gstRate,
        unit: 'program',
      },
    });
    const dueDate = inst.dueDate.toISOString().slice(0, 10);
    const draft = await this.sales.create(
      {
        kind: 'INVOICE',
        erpSchoolId: c.erpSchoolId,
        dueDate,
        notes: `Contract ${c.academicYear} · ${c.name}`,
        lines: [
          {
            productId: product.id,
            description: `${c.name} ${c.academicYear} — ${inst.label}`,
            hsnSac: c.hsnSac,
            unit: 'program',
            qty: 1,
            unitPrice: Number(inst.amount),
            gstRate: Number(c.gstRate),
          },
        ],
      },
      actor,
    );
    // Claim the instalment; a concurrent click loses and its draft is dropped.
    const claimed = await this.db.erpInstalment.updateMany({
      where: {
        id: instalmentId,
        OR: [{ invoiceId: null }, { invoiceId: inst.invoiceId }],
      },
      data: { invoiceId: draft.id },
    });
    if (!claimed.count) {
      await this.sales.discard(draft.id, actor);
      throw new ConflictException('Invoice was just generated by someone else');
    }
    await this.db.$transaction((tx) =>
      erpAudit(tx, actor, {
        entity: 'contract',
        entityId: c.id,
        action: 'invoice',
        after: { instalmentId, invoiceId: draft.id },
      }),
    );
    return this.get(c.id);
  }
}
