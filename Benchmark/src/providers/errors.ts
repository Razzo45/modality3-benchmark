export type ModelErrorKind =
  | "auth"
  | "payment"
  | "rate_limit"
  | "timeout"
  | "transport"
  | "refused"
  | "too_large"
  | "bad_request"
  | "not_found"
  | "empty"
  | "cancelled";

/** What a failed call looked like from outside, for the run page. Every text field has had any key removed. */
export interface CallDiagnosis {
  /** The API the adapter spoke, in the words of the run form. */
  api: string;
  /** The host the request went to. */
  host: string;
  /** The model id that was sent. */
  model: string;
  /** The HTTP status of the answer. Null when no answer arrived, or when the API reported the error inside a reply that began with 200. */
  status: number | null;
  /** The API's own name for the error, when it gives one. */
  errorType: string | null;
  errorCode: string | null;
  /** The API's id for the request, to quote to its support. */
  requestId: string | null;
  /** What the API said. */
  text: string;
}

/** A tested-model call that failed. The message never carries a key: it is scrubbed where it is built. */
export class ModelCallError extends Error {
  diagnosis?: CallDiagnosis;
  /** Set when the API itself said another attempt is pointless. */
  noRetry?: boolean;

  constructor(
    public readonly kind: ModelErrorKind,
    message: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
    public attempts = 1,
  ) {
    super(message);
    this.name = "ModelCallError";
  }
}

export const MODEL_ERROR_HELP: Record<ModelErrorKind, string> = {
  auth: "The API rejected the key. Check the key and that it may call this model.",
  payment: "The account has no credit or hit a spending limit.",
  rate_limit: "The API kept answering 'too many requests' after the retries.",
  timeout: "The API did not answer within the per-call time limit.",
  transport: "The connection failed or the API answered with a server error after the retries.",
  refused: "The model refused to answer.",
  too_large: "The request is larger than the model accepts.",
  bad_request: "The API rejected the request. A setting or the extra request JSON may not be valid for this model. A retry sends the same request, so start a new run with the setting changed.",
  not_found: "The API does not know this model id or address. Start a new run with the model id and base URL exactly as the provider writes them.",
  empty: "The model returned no text.",
  cancelled: "The call was cancelled.",
};

/** Which failures are worth another attempt inside one call. */
export function retryable(kind: ModelErrorKind): boolean {
  return kind === "rate_limit" || kind === "transport" || kind === "timeout";
}
