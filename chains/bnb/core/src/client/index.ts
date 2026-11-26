// The browser flows the website wires its buttons to. Everything here is browser-safe: viem, zod
// and Web Crypto only, with every network and wallet effect passed in through a deps object.
export {
  buildPayment,
  decodePaymentRequired,
  PaymentRequestError,
  PERMIT2_ADDRESS,
  permit2ApprovalTx,
  pickRequirement,
  WRAP_FEE_CEILING_USD,
} from "./x402.ts";
export type { BuiltPayment, PaymentRequired, Permit2Approval, WalletSigner } from "./x402.ts";

export { callMoi, errorCodeOf, moiErrorText, recoverPendingGift, sendGift, SendGiftError, wrapGift } from "./send.ts";
export type {
  AllowAmount,
  MoiApi,
  MoiReply,
  PendingGift,
  SendGiftDeps,
  SendGiftErrorCode,
  SendGiftInput,
  SendStep,
  WrapFee,
  WrapGiftDeps,
  WrapStep,
} from "./send.ts";

export { batchAllowed, checkBatchCalls, sendGiftBatch } from "./batch.ts";
export type { BatchCall, BatchOutcome, BatchStep, BatchWallet, PlainReason } from "./batch.ts";

export { claimGift, ClaimFlowError, confirmClaimed, loadGift, readLinkFromLocation } from "./claim.ts";
export type { ClaimFlowErrorCode, GiftView, LoadedGift } from "./claim.ts";

export { claimJudgeGift } from "./judge.ts";
