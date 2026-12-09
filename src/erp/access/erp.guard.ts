import {
  applyDecorators,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErpRole, Role } from '@prisma/client';
import { DatabaseService } from '../../database/database.service';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/roles/roles.guard';
import { CurrentUserPayload } from '../../auth/decorators/current-user.decorator';
import { ErpPerm, resolvePerms } from './permissions';

export interface ErpActor {
  lmsUserId: number;
  email: string;
  role: ErpRole;
  perms: ErpPerm[];
}

const PERM_KEY = 'erpPerm';
/** Permission a route needs (on top of ERP membership). */
export const ErpPermission = (perm: ErpPerm) => SetMetadata(PERM_KEY, perm);

/** The acting ERP member, set by ErpGuard. */
export const Actor = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): ErpActor =>
    ctx.switchToHttp().getRequest().erp,
);

/**
 * SSO on top of the LMS: the global JwtAuthGuard authenticates, RolesGuard
 * requires an LMS admin, then ErpGuard requires an active ErpMember row (super
 * admins are implicit OWNERs) holding the route's permission.
 */
@Injectable()
export class ErpGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly db: DatabaseService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const user = req.user as CurrentUserPayload | undefined;
    if (!user || user.impersonatorId)
      throw new ForbiddenException('ERP access denied');

    let role: ErpRole;
    let extra: string[] = [];
    if (user.isSuperAdmin) {
      role = ErpRole.OWNER;
    } else {
      const m = await this.db.erpMember.findUnique({
        where: { lmsUserId: user.id },
      });
      if (!m?.isActive)
        throw new ForbiddenException('You are not an ERP member');
      role = m.role;
      extra = m.extraPerms;
    }
    const perms = resolvePerms(role, extra);
    const need = this.reflector.getAllAndOverride<ErpPerm | undefined>(
      PERM_KEY,
      [ctx.getHandler(), ctx.getClass()],
    );
    if (!perms.includes(need ?? 'erp.view'))
      throw new ForbiddenException(`Missing ERP permission: ${need}`);

    req.erp = {
      lmsUserId: user.id,
      email: user.email,
      role,
      perms,
    } satisfies ErpActor;
    return true;
  }
}

/** `@Controller('erp/<path>')` gated to LMS admins who are ERP members. */
export const ErpController = (path: string) =>
  applyDecorators(
    Controller(`erp/${path}`.replace(/\/$/, '')),
    UseGuards(RolesGuard, ErpGuard),
    Roles(Role.admin),
  );
