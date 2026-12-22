import type { AdaptedEvidence } from './researchEvidence.js';
import { documentDateIso, object, short } from './researchIdentity.js';

type Status = 'deleted' | 'deletion_scheduled' | 'maintained' | 'not_listed' | 'unknown';
type Case = { document_number: string; document_id?: string };
type MaintenanceRecord = { maintenance_id: string; registered_date?: string; maintained_cases: Case[] };
export type TaxMaintenance = { status: Status; list_updated?: string; records?: MaintenanceRecord[] };
export type ListedMaintenance = MaintenanceRecord & { status: 'deleted' | 'deletion_scheduled'; deleted_ids: string[] };

const statuses = new Set<unknown>(['deleted', 'deletion_scheduled', 'maintained', 'not_listed', 'unknown']);
const date = (value: unknown) => documentDateIso(value) ?? undefined;
const identifier = (value: unknown) => typeof value === 'string' && /^\d{18}$/.test(value) ? value : undefined;
const cases = (value: unknown) => Array.isArray(value) ? value.slice(0, 10).map(object) : [];

function recordOf(value: Record<string, unknown>): MaintenanceRecord | undefined {
  const id = identifier(value.maintenanceId);
  if (!id) return;
  return { maintenance_id: id, registered_date: date(value.registeredDate), maintained_cases: cases(value.maintainedCases).flatMap(item => {
    const number = short(item.documentNumber, 160);
    return number ? [{ document_number: number, document_id: identifier(item.ntstDcmId) }] : [];
  }) };
}

export function isMaintenanceSearch(tool: string, args: Record<string, unknown>) {
  return tool === 'search_tax_interpretations' && args.type === 'maintenance'
    && !(typeof args.document_number === 'string' && args.document_number.trim());
}

export function documentMaintenance(doc: Record<string, unknown>, local: boolean, repository?: unknown): TaxMaintenance | undefined {
  if (local || doc.taxLevel === 'local' || doc.domain !== 'interpretation'
    || (doc.maintenance === undefined && repository !== 'zisu17/korean-taxlaw-mcp')) return;
  const value = object(doc.maintenance);
  const status = statuses.has(value.status) ? value.status as Status : 'unknown';
  const listUpdated = date(value.listUpdated);
  const records = Array.isArray(value.records) ? value.records.slice(0, 5).flatMap(row => {
    const record = recordOf(object(row));
    return record ? [record] : [];
  }) : [];
  const uncertain = (status === 'not_listed' || status === 'maintained') && (value.listStale || value.listIncomplete);
  return { status: uncertain ? 'unknown' : status,
    ...(listUpdated ? { list_updated: listUpdated } : {}), ...(records.length ? { records } : {}) };
}

/** A list row may identify an archived document even when its general search index or body lookup fails. */
export function listedMaintenance(data: Record<string, unknown>): ListedMaintenance[] {
  if (data.dateBasis !== 'maintenanceRegistered' || data.documentType !== '세법해석정비' || !Array.isArray(data.items)) return [];
  return data.items.slice(0, 20).flatMap(row => {
    const value = object(row), record = recordOf(value);
    if (!record || (value.state !== 'completed' && value.state !== 'scheduled')) return [];
    const ids = cases(value.deletedCases).flatMap(item => identifier(item.ntstDcmId) ?? []);
    return ids.length ? [{ ...record, status: value.state === 'completed' ? 'deleted' : 'deletion_scheduled', deleted_ids: ids }] : [];
  });
}

/** Positive deletion findings survive reopening an older snapshot. A listing is matched by exact source ID. */
export function maintenanceFor(receipt: AdaptedEvidence, evidence: AdaptedEvidence[]): TaxMaintenance | undefined {
  if (receipt.identity?.namespace !== 'nts' || receipt.identity.family !== 'tax_document') return;
  const id = identifier(receipt.identity.document_id);
  let observed = receipt.maintenance;
  let deletion = observed?.status === 'deleted' ? observed : undefined;
  if (id) for (const source of evidence) {
    if (source.identity?.namespace === 'nts' && source.identity.family === 'tax_document' && source.identity.document_id === id
      && source.maintenance) {
      observed = source.maintenance;
      if (observed.status === 'deleted') deletion = observed;
    }
    for (const row of source.maintenance_records ?? []) {
      if (row.deleted_ids.includes(id)) {
        const { status, deleted_ids: _ids, ...record } = row;
        observed = { status, records: [record] };
        if (status === 'deleted') deletion = observed;
      }
    }
  }
  return deletion ?? observed;
}

export function currentMaintenanceIssue(maintenance: TaxMaintenance | undefined) {
  if (maintenance?.status === 'deleted') return 'NTS_INTERPRETATION_DELETED';
  if (maintenance?.status === 'deletion_scheduled') return 'NTS_INTERPRETATION_DELETION_SCHEDULED';
  if (maintenance?.status === 'unknown') return 'NTS_INTERPRETATION_MAINTENANCE_UNCONFIRMED';
}
