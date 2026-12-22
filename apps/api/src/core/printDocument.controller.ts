/** Editor der Dokumentvorlagen: Vorschlag für einen Bereich und Vorschau mit einem echten Datensatz (mit den eigenen Rechten). */
import { Body, Controller, ForbiddenException, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser } from '../auth/auth';
import { renderPdfPages } from '../inbox/reader';
import { modelFor } from './access';
import type { UserContext } from './model';
import { checkDocument, renderSpec, suggestDocument } from './printDocument';
import { RecordsService } from './records.service';
import { hasPermission } from './registry';

const previewBody = z.object({ model: z.string().max(60), name: z.string().max(100).default(''), spec: z.unknown(), recordId: z.number().int().positive().nullable().optional() });

function may(user: UserContext) {
  if (!hasPermission(user.permissions, 'print_document', 'read')) throw new ForbiddenException({ message: 'Dafür fehlt das Recht „Dokumentvorlagen“' });
}

@Controller('print-documents')
export class PrintDocumentController {
  constructor(private readonly records: RecordsService) {}

  @Get('suggest/:model')
  suggest(@CurrentUser() user: UserContext, @Param('model') model: string) {
    may(user);
    return suggestDocument(modelFor(model, user, 'read'));
  }

  /** ohne recordId der neueste Datensatz; gibt es keinen, `record: null` */
  @Post('preview')
  @HttpCode(200)
  async preview(@CurrentUser() user: UserContext, @Body() body: unknown) {
    may(user);
    const p = previewBody.parse(body);
    const def = modelFor(p.model, user, 'read');
    const spec = checkDocument(def, p.spec);
    const id = p.recordId ?? (await this.records.list(def, user, { filters: {}, active: 'all', sort: '-id', limit: 1, offset: 0 })).items[0]?.id;
    if (!id) return { pages: [], record: null };
    const { buf } = await renderSpec(this.records, def, user, Number(id), p.name || 'Dokument', spec);
    const row = await this.records.read(def, user, Number(id));
    const pages = await renderPdfPages(buf, { dpi: 130, maxPages: 4 });
    return { pages: pages.map((b) => `data:image/png;base64,${b.toString('base64')}`), record: { id: Number(id), name: String(row[def.displayField] ?? `#${id}`) } };
  }
}
