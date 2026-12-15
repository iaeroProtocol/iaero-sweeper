// Keyed read-only RPC proxy exists only behind the native Pages shared D1 dispatcher.
// Next development or alternate hosting cannot bypass admission or read provider bindings.
const disabled = () =>
  Response.json(
    {code: 'RPC_GUARD_UNAVAILABLE', error: 'RPC read service requires the guarded Pages runtime.'},
    {status: 503, headers: {'cache-control': 'no-store', 'retry-after': '60'}}
  );

export const GET = disabled;
export const POST = disabled;
export const runtime = 'edge';
