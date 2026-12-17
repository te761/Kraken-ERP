/**
 * Prüfungen der Arbeitsmittel (Seite Arbeitssicherheit › Prüfungen):
 *  - GET /api/equipment/overview          Anzahl je Zustand (was der Benutzer sehen darf) und was er darf
 *  - GET /api/equipment/find?code=        Inventar- oder Seriennummer (auch vom Scanner) → Arbeitsmittel
 *  - GET /api/equipment/:id/entry         alles für die Prüfungserfassung: Arbeitsmittel, Geräteart, Grenzwerte,
 *                                         letzte Prüfungen und Vorgaben (Prüfer, zuletzt benutztes Prüfgerät)
 *  - GET /api/equipment/labels?ids=1,2    Etikettenbogen (QR-Code mit der Inventarnummer)
 * Gespeichert wird die Prüfung über /api/models/equipment_test – dort prüft die Datenbank Grenzwerte und Pflichtangaben.
 */
import { Controller, ForbiddenException, Get, NotFoundException, Param, ParseIntPipe, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { CurrentUser } from '../auth/auth';
import type { UserContext } from '../core/model';
import { isModelOn } from '../core/modules';
import { getModel, hasPermission } from '../core/registry';
import { RecordsService } from '../core/records.service';
import { renderLabels } from '../core/pdf';
import { UserError } from '../core/errors';
import { db } from '../db/client';
import { equipment, equipmentKinds, equipmentTests } from '../db/schema';
import { equipmentLabels, equipmentLimits } from '../models/equipment';

function model() {
  if (!isModelOn('equipment')) throw new NotFoundException('Arbeitsmittel: Modul Arbeitssicherheit ist ausgeschaltet');
  return getModel('equipment')!;
}
function mayRead(user: UserContext) {
  const def = model();
  if (!hasPermission(user.permissions, 'equipment', 'read')) throw new ForbiddenException('Keine Berechtigung für Arbeitsmittel');
  return def;
}

@Controller('equipment')
export class EquipmentController {
  constructor(private readonly records: RecordsService) {}

  @Get('overview')
  async overview(@CurrentUser() user: UserContext) {
    const def = mayRead(user);
    const rows = await db
      .select({ state: equipment.state, n: sql<number>`count(*)::int` })
      .from(equipment)
      .where(and(eq(equipment.active, true), ...this.records.accessFilter(def, user)))
      .groupBy(equipment.state);
    const counts: Record<string, number> = { ok: 0, due: 0, overdue: 0, failed: 0, defect: 0, unknown: 0 };
    for (const r of rows) counts[r.state] = r.n;
    return {
      counts,
      can: {
        test: hasPermission(user.permissions, 'equipment_test', 'create'),
        write: hasPermission(user.permissions, 'equipment', 'write'),
        create: hasPermission(user.permissions, 'equipment', 'create'),
      },
    };
  }

  @Get('find')
  async find(@CurrentUser() user: UserContext, @Query('code') raw?: string) {
    const def = mayRead(user);
    // QR-Codes alter Etiketten enthalten manchmal eine Adresse: das letzte Stück zählt
    const code = (raw ?? '').trim().replace(/^.*\//, '').slice(0, 100);
    if (!code) throw new UserError('Keine Nummer angegeben', 400);
    const rows = await db
      .select({ id: equipment.id, active: equipment.active })
      .from(equipment)
      .where(and(or(sql`upper(${equipment.number}) = upper(${code})`, sql`upper(${equipment.serialNumber}) = upper(${code})`), ...this.records.accessFilter(def, user)))
      .orderBy(desc(equipment.active), equipment.id)
      .limit(2);
    if (!rows.length) throw new UserError(`Kein Arbeitsmittel mit der Nummer „${code}“`, 404);
    return { id: rows[0].id, active: rows[0].active };
  }

  @Get('labels')
  async labels(@CurrentUser() user: UserContext, @Res() res: Response, @Query('ids') raw?: string, @Query('skip') skip?: string) {
    const def = mayRead(user);
    const ids = [...new Set((raw ?? '').split(',').map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 240);
    if (!ids.length) throw new UserError('Keine Arbeitsmittel gewählt', 400);
    const visible = (
      await db
        .select({ id: equipment.id })
        .from(equipment)
        .where(and(inArray(equipment.id, ids), ...this.records.accessFilter(def, user)))
    ).map((r) => r.id);
    const labels = await db.transaction((tx) => equipmentLabels(tx, visible));
    const pdf = await renderLabels(labels, { skip: Math.min(Math.max(Number(skip) || 0, 0), 23) });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent('Etiketten Arbeitsmittel.pdf')}`);
    res.send(pdf);
  }

  @Get(':id/entry')
  async entry(@CurrentUser() user: UserContext, @Param('id', ParseIntPipe) id: number) {
    const def = mayRead(user);
    const record = await this.records.read(def, user, id); // prüft Unternehmen und Zeilenrechte
    const [kind] = await db.select().from(equipmentKinds).where(eq(equipmentKinds.id, record.kindId as number));
    const limits = await db.transaction((tx) => equipmentLimits(tx, id));
    const tests = await db
      .select({
        id: equipmentTests.id,
        number: equipmentTests.number,
        testedOn: equipmentTests.testedOn,
        testType: equipmentTests.testType,
        testerName: equipmentTests.testerName,
        result: equipmentTests.result,
        nextDue: equipmentTests.nextDue,
        limitNotes: equipmentTests.limitNotes,
        defects: equipmentTests.defects,
      })
      .from(equipmentTests)
      .where(and(eq(equipmentTests.equipmentId, id), eq(equipmentTests.active, true)))
      .orderBy(desc(equipmentTests.testedOn), desc(equipmentTests.id))
      .limit(5);
    // Vorgabe für das Prüfgerät: das, mit dem dieser Benutzer zuletzt geprüft hat
    const [last] = await db
      .select({ instrument: equipmentTests.instrument, testerPartnerId: equipmentTests.testerPartnerId })
      .from(equipmentTests)
      .where(and(eq(equipmentTests.createdBy, user.id), sql`${equipmentTests.instrument} IS NOT NULL`))
      .orderBy(desc(equipmentTests.id))
      .limit(1);
    return {
      equipment: record,
      kind: kind ? { id: kind.id, name: kind.name, method: kind.method, basis: kind.basis, tester: kind.tester, userCheck: kind.userCheck } : null,
      limits,
      tests,
      defaults: { testerName: user.name, instrument: last?.instrument ?? '' },
      can: { test: hasPermission(user.permissions, 'equipment_test', 'create') && Boolean(record.active) },
    };
  }
}
