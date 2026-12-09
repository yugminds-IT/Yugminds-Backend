import { Injectable } from '@nestjs/common';
import { Role } from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { tenantContext } from '../../tenants/tenant-context';

export interface LmsSchool {
  id: string;
  name: string;
  schoolCode: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  state: string | null;
  principalName: string | null;
  isActive: boolean;
  deleted: boolean;
  studentCount: number;
  teacherCount: number;
  admins: { name: string | null; email: string; contactPhone: string | null }[];
}

export interface LmsTeacherAssignment {
  teacherUserId: number;
  name: string | null;
  email: string;
  schoolId: string;
  workingDays: number[];
}

/**
 * The ONLY place ERP code reads LMS data (read-only). Also served to outside
 * callers as GET /internal/lms/* (InternalController) — that's the published
 * contract; if the ERP is ever split out, swap these Prisma reads for HTTP
 * calls to those endpoints and nothing else changes.
 */
@Injectable()
export class LmsGateway {
  constructor(private readonly db: DatabaseService) {}

  listSchools(): Promise<LmsSchool[]> {
    return tenantContext.runSuperAdmin(async () => {
      const rows = await this.db.school.findMany({
        orderBy: { name: 'asc' },
        select: {
          id: true,
          name: true,
          schoolCode: true,
          email: true,
          phone: true,
          city: true,
          state: true,
          principalName: true,
          isActive: true,
          deletedAt: true,
          _count: {
            select: {
              studentSchools: { where: { isActive: true } },
              teacherSchools: true,
            },
          },
          schoolAdmins: {
            select: {
              user: {
                select: {
                  email: true,
                  profile: { select: { fullName: true, phone: true } },
                },
              },
            },
          },
        },
      });
      return rows.map((s) => ({
        id: s.id,
        name: s.name,
        schoolCode: s.schoolCode,
        email: s.email,
        phone: s.phone,
        city: s.city,
        state: s.state,
        principalName: s.principalName,
        isActive: s.isActive,
        deleted: !!s.deletedAt,
        studentCount: s._count.studentSchools,
        teacherCount: s._count.teacherSchools,
        admins: s.schoolAdmins.map((a) => ({
          name: a.user.profile?.fullName ?? null,
          email: a.user.email,
          contactPhone: a.user.profile?.phone ?? null,
        })),
      }));
    });
  }

  /** Teacher ↔ school assignments with weekly working days (staff-cost split). */
  listTeacherAssignments(): Promise<LmsTeacherAssignment[]> {
    return tenantContext.runSuperAdmin(async () => {
      const rows = await this.db.teacherSchool.findMany({
        where: { teacher: { deletedAt: null } },
        select: {
          schoolId: true,
          workingDays: true,
          teacher: {
            select: {
              id: true,
              email: true,
              profile: { select: { fullName: true } },
            },
          },
        },
      });
      return rows.map((r) => ({
        teacherUserId: r.teacher.id,
        name: r.teacher.profile?.fullName ?? null,
        email: r.teacher.email,
        schoolId: r.schoolId,
        workingDays: r.workingDays,
      }));
    });
  }

  /** An active LMS admin account by email (who may be made an ERP member). */
  findAdminByEmail(email: string) {
    return tenantContext.runSuperAdmin(() =>
      this.db.user.findFirst({
        where: {
          email: email.trim().toLowerCase(),
          role: Role.admin,
          isActive: true,
          deletedAt: null,
        },
        select: { id: true, email: true },
      }),
    );
  }
}
