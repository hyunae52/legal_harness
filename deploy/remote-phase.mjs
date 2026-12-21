// Mirror autodeploy/providers.py's public codes at the reporting boundary.
// No worker exception text, stderr or unrecognized code is a public diagnostic.
const smokeCodes = new Set([
  'INVALID_SMOKE_PORT', 'MCP_SMOKE_RPC_FAILED', 'SMOKE_PUBLIC_ACCESS_REQUIRED',
  'SMOKE_REASONING_V2_ENABLED_OR_UNKNOWN', 'SMOKE_PARTIAL_CATALOG',
  'SMOKE_PUBLIC_CATALOG_MISMATCH', 'SMOKE_MCP_HANDSHAKE_OVER_LIMIT',
  'SMOKE_INPUT_VALIDATION_FAILED', 'SMOKE_LAW_LOOKUP_FAILED',
  'SMOKE_TAX_BODY_UNAVAILABLE', 'SMOKE_TAX_LOOKUP_FAILED',
]);

// An SSH failure does not prove the remote operation stopped. Only the helper's
// completed failure record permits ordinary gate recovery.
export async function runRemotePhase(name, invoke, onCompleted) {
  const uncertain = () => Object.assign(Error('Remote operation completion unconfirmed'), { operation_state_unknown: true, phase: name });
  const parse = stdout => {
    try {
      const event = JSON.parse(String(stdout).trim());
      if (event.phase === name && ['pass', 'failed'].includes(event.status) && Number.isFinite(Date.parse(event.finished_at))) return event;
    } catch { /* No trustworthy completion record. */ }
  };
  let result;
  try { result = await invoke(); }
  catch (error) {
    const event = parse(error.stdout);
    if (error.code === 1 && event?.status === 'failed' && !event.operation_state_unknown) {
      const failure = { phase: name, status: 'failed' };
      if (name === 'verify-candidate' && smokeCodes.has(event.error_code)) failure.error_code = event.error_code;
      onCompleted?.(failure);
      throw Error('Remote phase completed with failure');
    }
    throw uncertain();
  }
  const event = parse(result.stdout);
  if (!event || event.status !== 'pass' || event.operation_state_unknown) throw uncertain();
  onCompleted?.(event);
  return event;
}
