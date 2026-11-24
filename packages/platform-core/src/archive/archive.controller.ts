import {
  BadRequestException,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Res,
  UnauthorizedException,
  Body,
} from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import type { ArchiveArtifactRef } from './archive.types.js';
import { SESSION_ID_RE } from './archive.types.js';
import { WorkspaceArchiveService } from './workspace-archive.service.js';
import { ARCHIVE_INTERNAL_TOKEN } from './archive.tokens.js';

/**
 * 平台内部存档端点（不进对外 OpenAI 兼容契约）：
 * - POST /internal/workspace/archive   触发一次归档（同步执行；桥侧 turn 末为异步调用）
 * - POST /internal/workspace/restore   恢复指定/最新完整代
 * - POST /internal/workspace/artifacts 上传 out/ 产物（base64）
 *
 * 鉴权：X-Internal-Token；token 未配置（占位）时 local 放行，非 local 由部署层注入。
 */
interface ByteResponse {
  setHeader(name: string, value: string): void;
  end(body?: Buffer): void;
}

@Controller('internal/workspace')
export class ArchiveController {
  constructor(
    private readonly service: WorkspaceArchiveService,
    @Inject(ARCHIVE_INTERNAL_TOKEN) private readonly internalToken: string,
  ) {}

  private assertToken(presented: string | undefined): void {
    if (!this.internalToken) return;
    if (typeof presented !== 'string' || presented === '') {
      throw new UnauthorizedException('missing X-Internal-Token');
    }
    const a = Buffer.from(presented, 'utf8');
    const b = Buffer.from(this.internalToken, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException('invalid X-Internal-Token');
    }
  }

  @Post('archive')
  async archive(
    @Headers('x-internal-token') token: string | undefined,
    @Body() body: { sessionId?: string },
  ) {
    this.assertToken(token);
    const sessionId = body?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new BadRequestException('sessionId 必填');
    }
    return this.service.archive(sessionId);
  }

  @Post('restore')
  async restore(
    @Headers('x-internal-token') token: string | undefined,
    @Body() body: { sessionId?: string; generation?: number },
  ) {
    this.assertToken(token);
    const sessionId = body?.sessionId;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new BadRequestException('sessionId 必填');
    }
    const generation =
      body.generation === undefined ? undefined : Number(body.generation);
    if (generation !== undefined && (!Number.isInteger(generation) || generation < 1)) {
      throw new BadRequestException('generation 必须为正整数');
    }
    return this.service.restore(sessionId, generation);
  }

  @Post('artifacts')
  @HttpCode(200)
  async uploadArtifact(
    @Headers('x-internal-token') token: string | undefined,
    @Body() body: { sessionId?: string; relPath?: string; dataBase64?: string },
  ): Promise<ArchiveArtifactRef> {
    this.assertToken(token);
    const sessionId = body?.sessionId;
    const relPath = body?.relPath;
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new BadRequestException('sessionId 必填');
    }
    if (typeof relPath !== 'string' || relPath === '') {
      throw new BadRequestException('relPath 必填');
    }
    if (typeof body?.dataBase64 !== 'string' || body.dataBase64 === '') {
      throw new BadRequestException('dataBase64 必填');
    }
    const data = Buffer.from(body.dataBase64, 'base64');
    return this.service.uploadArtifact(sessionId, relPath, data);
  }

  /** 列出会话产物元数据（门户消息挂载产物清单用）。 */
  @Get('artifacts/:sessionId')
  async listArtifacts(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sessionId') sessionId: string,
  ) {
    this.assertToken(token);
    if (!SESSION_ID_RE.test(sessionId)) {
      throw new BadRequestException('sessionId 非法');
    }
    return this.service.listArtifacts(sessionId);
  }

  /** 按内容寻址下载产物字节；不存在返回 404。 */
  @Get('artifacts/:sessionId/:checksum')
  async downloadArtifact(
    @Headers('x-internal-token') token: string | undefined,
    @Param('sessionId') sessionId: string,
    @Param('checksum') checksum: string,
    @Res() res: ByteResponse,
  ): Promise<void> {
    this.assertToken(token);
    if (!SESSION_ID_RE.test(sessionId) || !/^[a-f0-9]{64}$/u.test(checksum)) {
      throw new BadRequestException('sessionId 或 checksum 非法');
    }
    const data = await this.service.readArtifact(sessionId, checksum);
    if (!data) {
      throw new NotFoundException('产物不存在或已被清理');
    }
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-length', String(data.length));
    res.setHeader('content-disposition', `attachment; filename="${checksum}"`);
    res.end(data);
  }
}
