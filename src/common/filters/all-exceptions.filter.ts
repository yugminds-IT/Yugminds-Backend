import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<
      Request & { user?: { id?: number; email?: string } }
    >();
    const response = ctx.getResponse();

    let status: number;
    let body: { statusCode: number; message: string; error?: string };

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      if (typeof res === 'object' && res !== null && 'message' in res) {
        const o = res as {
          statusCode?: number;
          message?: string;
          error?: string;
        };
        body = {
          statusCode: o.statusCode ?? status,
          message: o.message ?? 'Error',
          ...(o.error != null && { error: o.error }),
        };
      } else {
        body = { statusCode: status, message: (res as string) || 'Error' };
      }
    } else {
      const prisma = exception as {
        code?: string;
        message?: string;
        meta?: {
          target?: string[];
          driverAdapterError?: {
            cause?: { constraint?: { fields?: string[] } };
          };
        };
      };
      if (prisma?.code === 'P2002') {
        status = HttpStatus.BAD_REQUEST;
        // With the pg driver adapter Prisma leaves meta.target empty; the
        // fields are on driverAdapterError, and always in the message text.
        const target =
          prisma.meta?.target ??
          prisma.meta?.driverAdapterError?.cause?.constraint?.fields ??
          /fields: \(([^)]*)\)/
            .exec(prisma.message ?? '')?.[1]
            ?.replace(/`/g, '') ??
          [];
        const targetStr = Array.isArray(target)
          ? target.join(',').toLowerCase()
          : String(target ?? '').toLowerCase();
        let message = 'A record with these values already exists';
        if (
          targetStr.includes('email') ||
          targetStr === 'email' ||
          (targetStr.includes('user') && targetStr.includes('email'))
        ) {
          message = 'Email is already in use';
        } else if (
          targetStr.includes('teacherid') &&
          targetStr.includes('schoolid') &&
          targetStr.includes('reportdate') &&
          targetStr.includes('periodid')
        ) {
          message =
            'A report for this period has already been submitted for this date.';
        }
        body = {
          statusCode: status,
          message,
          error: 'Bad Request',
        };
      } else {
        status = HttpStatus.INTERNAL_SERVER_ERROR;
        body = { statusCode: status, message: 'Internal server error' };
      }
    }

    const isHttp = exception instanceof HttpException;

    const method = (request as any)?.method;
    const url = (request as any)?.url;
    const user = (request as any)?.user;

    // Basic console logging for all API errors
    // Includes method, url, status, user, and stack/message.
    // You can later replace console.* with a proper logger.

    // An expired/missing token is an expected, self-healing event (the client
    // refreshes and retries) — log one short line, not an error dump.
    if (status === 401) {
      console.warn(`[AUTH] 401 ${method} ${url}`);
    } else
      console.error(
        '[API_ERROR]',
        JSON.stringify(
          {
            method,
            url,
            status,
            user: user
              ? {
                  id: user.id,
                  email: user.email,
                  role: user.role,
                }
              : null,
            message:
              isHttp && exception.getResponse
                ? exception.getResponse()
                : ((exception as any)?.message ?? 'Unknown error'),
          },
          null,
          2,
        ),
      );

    if (!response || typeof response.status !== 'function') {
      throw exception;
    }

    return response.status(status).json(body);
  }
}
