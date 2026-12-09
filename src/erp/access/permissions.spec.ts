import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ERP_PERMS, resolvePerms } from './permissions';
import { ErpGuard } from './erp.guard';

describe('ERP permissions', () => {
  it('OWNER gets everything, VIEWER only view', () => {
    expect(resolvePerms('OWNER').sort()).toEqual([...ERP_PERMS].sort());
    expect(resolvePerms('VIEWER')).toEqual(['erp.view']);
  });

  it('extra grants add known perms and ignore unknown ones', () => {
    expect(
      resolvePerms('VIEWER', ['audit.view', 'nope', 'audit.view']),
    ).toEqual(['erp.view', 'audit.view']);
  });

  describe('ErpGuard', () => {
    const ctx = (user: any, need?: string) => {
      const req: any = { user };
      return {
        req,
        ctx: {
          switchToHttp: () => ({ getRequest: () => req }),
          getHandler: () => need,
          getClass: () => undefined,
        } as any,
      };
    };
    const reflector = {
      getAllAndOverride: (_k: string, [h]: any[]) => h,
    } as unknown as Reflector;
    const guard = (member: any) =>
      new ErpGuard(reflector, {
        erpMember: { findUnique: async () => member },
      } as any);

    it('treats super admins as OWNER without a member row', async () => {
      const { req, ctx: c } = ctx(
        { id: 1, email: 'a@x', isSuperAdmin: true },
        'members.manage',
      );
      await expect(guard(null).canActivate(c)).resolves.toBe(true);
      expect(req.erp.role).toBe('OWNER');
    });

    it('denies non-members, inactive members, impersonation and missing perms', async () => {
      const admin = { id: 2, email: 'b@x', isSuperAdmin: false };
      await expect(guard(null).canActivate(ctx(admin).ctx)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        guard({ isActive: false, role: 'OWNER', extraPerms: [] }).canActivate(
          ctx(admin).ctx,
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        guard({ isActive: true, role: 'OWNER', extraPerms: [] }).canActivate(
          ctx({ ...admin, impersonatorId: 9 }).ctx,
        ),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        guard({ isActive: true, role: 'SALES', extraPerms: [] }).canActivate(
          ctx(admin, 'stock.adjust').ctx,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('allows a member with the permission (via role or extra grant)', async () => {
      const admin = { id: 2, email: 'b@x', isSuperAdmin: false };
      await expect(
        guard({
          isActive: true,
          role: 'SALES',
          extraPerms: ['stock.adjust'],
        }).canActivate(ctx(admin, 'stock.adjust').ctx),
      ).resolves.toBe(true);
    });
  });
});
