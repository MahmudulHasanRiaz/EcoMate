import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { FastifyRequest, FastifyReply } from 'fastify';
import { ServerResponse } from 'node:http';
import { captureError } from '../../observability/sentry';

const PRISMA_USER_MESSAGES: Record<string, string> = {
  P2000: 'The provided value is too long for the column.',
  P2002: 'A record with this value already exists.',
  P2003: 'Referenced record not found.',
  P2025: 'Record not found.',
  P1001: 'Database connection failed. Please try again.',
  P1002: 'Database server timed out. Please try again.',
  P1017: 'Database server disconnected. Please try again.',
  P2011: 'Upload data is incomplete. One or more required fields are missing.',
  P2014: 'A required related record is missing.',
  P2016: 'Query interpretation error. Please try again.',
  P2021: 'This feature is temporarily unavailable. Database setup in progress.',
  P2023: 'Database schema update in progress. Please try again shortly.',
  P2039: 'A required database relation is missing. Please contact support.',
};

function parsePrismaError(exception: { code: string; meta?: unknown; message: string }): {
  status: number;
  message: string;
} {
  const code = exception.code;
  const userMsg =
    PRISMA_USER_MESSAGES[code] ||
    'A database error occurred. Please try again.';

  let detail = '';
  if (code === 'P2002' && exception.meta) {
    const target = Array.isArray((exception.meta as any).target)
      ? (exception.meta as any).target.join(', ')
      : '';
    detail = target ? ` (${target})` : '';
  }
  if (code === 'P2003' && exception.meta) {
    detail = (exception.meta as any)?.field_name
      ? ` (${(exception.meta as any).field_name})`
      : '';
  }

  const statusMap: Record<string, number> = {
    P2000: HttpStatus.BAD_REQUEST,
    P2002: HttpStatus.CONFLICT,
    P2003: HttpStatus.BAD_REQUEST,
    P2011: HttpStatus.BAD_REQUEST,
    P2014: HttpStatus.BAD_REQUEST,
    P2016: HttpStatus.BAD_REQUEST,
    P2025: HttpStatus.NOT_FOUND,
    P1001: HttpStatus.SERVICE_UNAVAILABLE,
    P1002: HttpStatus.SERVICE_UNAVAILABLE,
    P1017: HttpStatus.SERVICE_UNAVAILABLE,
    P2021: HttpStatus.SERVICE_UNAVAILABLE,
    P2023: HttpStatus.SERVICE_UNAVAILABLE,
  };

  return {
    status: statusMap[code] || HttpStatus.INTERNAL_SERVER_ERROR,
    message: userMsg + detail,
  };
}

function sendResponse(
  response: FastifyReply | ServerResponse,
  status: number,
  body: Record<string, unknown>,
) {
  if ('code' in response) {
    response.code(status).send(body);
  } else {
    const res = response;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<FastifyReply | ServerResponse>();
    const request = ctx.getRequest<FastifyRequest>();

    // Handle database errors (Prisma-shaped P#### codes from the
    // Drizzle legs) with user-friendly messages
    if (
      exception &&
      typeof exception === 'object' &&
      typeof (exception as { code?: unknown }).code === 'string' &&
      /^P\d{4}$/.test((exception as { code: string }).code)
    ) {
      const dbError = exception as unknown as {
        code: string;
        meta?: unknown;
        message: string;
      };
      const { status, message } = parsePrismaError(dbError);
      const body = {
        message,
        statusCode: status,
        timestamp: new Date().toISOString(),
        path: request.url.split('?')[0],
      };

      this.logger.warn(
        `Database error ${dbError.code} at ${request.method} ${request.url.split('?')[0]}: ${dbError.message}`,
      );

      sendResponse(response, status, body);
      return;
    }

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const message =
      exception instanceof HttpException
        ? exception.getResponse()
        : {
            statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
            message: 'Internal server error',
          };

    if (status === HttpStatus.INTERNAL_SERVER_ERROR) {
      this.logger.error(
        `Unhandled Exception at ${request.method} ${request.url.split('?')[0]}`,
        exception instanceof Error ? exception.stack : String(exception),
      );
      // Phase 8 Stage 2 item 20: report 500s to Sentry when enabled; a
      // no-op without a real SENTRY_DSN.
      captureError(exception);
    }

    const payload: Record<string, unknown> =
      typeof message === 'string'
        ? { message }
        : (message as Record<string, unknown>);
    const body = {
      ...payload,
      timestamp: new Date().toISOString(),
      path: request.url.split('?')[0],
    };

    sendResponse(response, status, body);
  }
}
