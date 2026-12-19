import { ERROR_CODES, notFoundCode, type ErrorCode } from './error-codes.js';

/**
 * Base application error with HTTP status codes
 * All custom errors should extend this class. The code must be in the catalog (error-codes.ts, P49).
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly isOperational: boolean;

  constructor(
    message: string,
    statusCode: number = 500,
    code: ErrorCode = 'INTERNAL_ERROR',
    isOperational: boolean = true
  ) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.isOperational = isOperational;

    // Capture stack trace
    Error.captureStackTrace(this, this.constructor);

    // Set the prototype explicitly for proper instanceof checks
    Object.setPrototypeOf(this, AppError.prototype);
  }
}

/**
 * P49: a refusal with its own code. The status comes from the catalog, so the compiler refuses a code that is not there.
 * `message` stays the English sentence (log text, and what an old app still shows); `params` carries the values the app
 * puts in its own text (`{name}`, `{max}`; money as a number in reais).
 */
/** A value of `params`: a text or a number, or (P48 06) a list of flat records, e.g. the paid invoices a change would touch. */
export type ErrorParamValue = string | number | ReadonlyArray<Readonly<Record<string, string | number>>>;

export class CodedError extends AppError {
  // `declare`: no own property when there are no params, so the response stays as it was
  declare public readonly params?: Record<string, ErrorParamValue>;

  constructor(code: ErrorCode, message: string, params?: Record<string, ErrorParamValue>) {
    super(message, ERROR_CODES[code].status, code);
    if (params !== undefined) this.params = params;
  }
}

// ============================================================================
// AUTHENTICATION ERRORS (401)
// ============================================================================

export class UnauthorizedError extends AppError {
  constructor(message: string = 'Authentication required') {
    super(message, 401, 'UNAUTHORIZED');
  }
}

export class InvalidTokenError extends AppError {
  constructor(message: string = 'Invalid or expired token') {
    super(message, 401, 'INVALID_TOKEN');
  }
}

export class EmailNotVerifiedError extends AppError {
  constructor(message: string = 'Email verification required') {
    super(message, 401, 'EMAIL_NOT_VERIFIED');
  }
}

// ============================================================================
// AUTHORIZATION ERRORS (403)
// ============================================================================

export class ForbiddenError extends AppError {
  constructor(message: string = 'Access denied') {
    super(message, 403, 'FORBIDDEN');
  }
}

export class InsufficientRoleError extends AppError {
  constructor(message: string = 'Insufficient permissions for this action') {
    super(message, 403, 'INSUFFICIENT_ROLE');
  }
}

// ============================================================================
// NOT FOUND ERRORS (404)
// ============================================================================

/** 404 whose code names the resource (TRANSACTION_NOT_FOUND, …; NOT_FOUND_RESOURCES), or NOT_FOUND for a label outside the list */
export class NotFoundError extends AppError {
  constructor(resource: string = 'Resource') {
    super(`${resource} not found`, 404, notFoundCode(resource));
  }
}

// ============================================================================
// VALIDATION ERRORS (400)
// ============================================================================

export class ValidationError extends AppError {
  public readonly details: Record<string, string[]>;

  constructor(message: string = 'Validation failed', details: Record<string, string[]> = {}) {
    super(message, 400, 'VALIDATION_ERROR');
    this.details = details;
  }
}

/** 400: a split or settlement names the person who stands for the requesting user ("you" is never someone to split with) */
export class PersonIsSelfError extends AppError {
  constructor(message: string = 'This person is you: you cannot split a cost or settle with yourself') {
    super(message, 400, 'PERSON_IS_SELF');
  }
}

/** 400: category is referenced by transactions, budgets or recurring (use code CATEGORY_IN_USE for i18n) */
export class CategoryInUseError extends AppError {
  constructor(message: string = 'Category is in use') {
    super(message, 400, 'CATEGORY_IN_USE');
  }
}

/** 400: a category merge that cannot happen (code tells the UI why: CATEGORY_MERGE_SELF, CATEGORY_MERGE_TYPE_MISMATCH, CATEGORY_MERGE_TARGET_INVALID) */
export class CategoryMergeError extends AppError {
  constructor(code: 'CATEGORY_MERGE_SELF' | 'CATEGORY_MERGE_TYPE_MISMATCH' | 'CATEGORY_MERGE_TARGET_INVALID' | 'CATEGORY_MERGE_BUDGET_UNRESOLVABLE' | 'CATEGORY_MERGE_SHARE_OVER_LIMIT', message: string) {
    super(message, 400, code);
  }
}

// ============================================================================
// CONFLICT ERRORS (409)
// A refusal is new CodedError('<CODE>', …) with a code of the catalog (P49): there is no generic BadRequestError or
// ConflictError any more (ticket 21), so a refusal without a code does not compile.
// ============================================================================

/** 409: another category (custom or system) of the same type already has this name */
export class CategoryNameTakenError extends AppError {
  constructor(message: string = 'Category with this name and type already exists') {
    super(message, 409, 'CATEGORY_NAME_TAKEN');
  }
}

// ============================================================================
// RATE LIMIT ERRORS (429)
// ============================================================================

export class RateLimitError extends AppError {
  constructor(message: string = 'Too many requests') {
    super(message, 429, 'RATE_LIMIT_EXCEEDED');
  }
}

/** 429 with a retry delay: the error handler sends it as the Retry-After header. */
export class TooManyRequestsError extends AppError {
  constructor(
    message: string = 'Too many requests, try again later',
    public readonly retryAfterSeconds: number = 60
  ) {
    super(message, 429, 'TOO_MANY_REQUESTS');
  }
}
