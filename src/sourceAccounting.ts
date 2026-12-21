/** Server-owned source names shared by usage and retrieval outcomes, even before tools/list. */
export const lists: ReadonlySet<string> = new Set(['search_decisions', 'search_law', 'search_tax_interpretations', 'search_tax_decisions',
  'search_local_tax_interpretations', 'search_local_tax_decisions', 'search_tax_guidance', 'search_tax_forms']);
export const reads: ReadonlySet<string> = new Set(['get_decision_text', 'get_law_text', 'get_tax_document', 'get_tax_guidance', 'read_tax_attachment']);
export const lookups: ReadonlySet<string> = new Set(['lookup_tax_document', 'lookup_local_tax_document']);
export const compounds: ReadonlySet<string> = new Set(['search_taxlaw', 'execute_tool', 'legal_research']);
export const outcomeTools: ReadonlySet<string> = new Set([...lists, ...reads, ...lookups, ...compounds]);

/** Resolve the wrapper's target before each recorder applies its allowlist. */
export function sourceToolLabel(name: string, args: Record<string, unknown>) {
  return name === 'execute_tool' && typeof args?.tool_name === 'string' && args.tool_name.trim()
    ? args.tool_name.trim() : name;
}
