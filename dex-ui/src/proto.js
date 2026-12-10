// Protobuf schema of the kaptra.dex.v1 messages used by the UI. It mirrors
// proto/kaptra/dex/v1/*.proto without the gogoproto options (they only affect
// Go code; the wire format is the same).
import protobuf from "protobufjs";

const SCHEMA = `
syntax = "proto3";
package kaptra.dex.v1;

message Params { string swap_fee = 1; string pool_creation_fee = 2; string fee_denom = 3; repeated string quote_denoms = 4; }
message Pool { uint64 id = 1; string denom_a = 2; string denom_b = 3; string reserve_a = 4; string reserve_b = 5; string total_shares = 6; string creator = 7; }
message Position { uint64 pool_id = 1; string owner = 2; string shares = 3; }

message MsgCreatePool { string creator = 1; string denom_a = 2; string amount_a = 3; string denom_b = 4; string amount_b = 5; }
message MsgAddLiquidity { string sender = 1; uint64 pool_id = 2; string max_amount_a = 3; string max_amount_b = 4; string min_shares = 5; }
message MsgRemoveLiquidity { string sender = 1; uint64 pool_id = 2; string shares = 3; string min_amount_a = 4; string min_amount_b = 5; }
message MsgSwapExactIn { string sender = 1; string denom_in = 2; string amount_in = 3; repeated uint64 routes = 4; string denom_out = 5; string min_amount_out = 6; }

message QueryParamsRequest {}
message QueryParamsResponse { Params params = 1; }
message QueryPoolsRequest { uint64 start_after_id = 1; uint32 limit = 2; }
message QueryPoolsResponse { repeated Pool pools = 1; }
message QueryPositionRequest { uint64 pool_id = 1; string owner = 2; }
message QueryPositionResponse { Position position = 1; string amount_a = 2; string amount_b = 3; }
message QueryPositionsByOwnerRequest { string owner = 1; }
message QueryPositionsByOwnerResponse { repeated Position positions = 1; }
message QuerySimulateSwapRequest { string denom_in = 1; string amount_in = 2; repeated uint64 routes = 3; }
message QuerySimulateSwapResponse { string denom_out = 1; string amount_out = 2; }
`;

const root = protobuf.parse(SCHEMA, { keepCase: true }).root;
export const T = (name) => root.lookupType("kaptra.dex.v1." + name);

export const MSG = {
  CreatePool: "/kaptra.dex.v1.MsgCreatePool",
  AddLiquidity: "/kaptra.dex.v1.MsgAddLiquidity",
  RemoveLiquidity: "/kaptra.dex.v1.MsgRemoveLiquidity",
  SwapExactIn: "/kaptra.dex.v1.MsgSwapExactIn",
};

export function registerDexTypes(registry) {
  for (const [name, url] of Object.entries(MSG)) registry.register(url, T("Msg" + name));
}

// toPlain converts a decoded message to plain JS (uint64 as strings).
export function toPlain(type, msg) {
  return type.toObject(msg, { longs: String, defaults: true, arrays: true });
}
