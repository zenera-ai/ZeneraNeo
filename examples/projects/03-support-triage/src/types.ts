// ---------------------------------------------------------------------------
// The vocabulary every other module shares
// ---------------------------------------------------------------------------

export const CATEGORIES = [
    'technical_support',
    'billing',
    'account_access',
    'service_outage',
    'general_inquiry',
    'meeting_request',
    'informational',
    'unknown',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Priority = (typeof PRIORITIES)[number];

/**
 * The operation lifecycle. Every transition is checked against TRANSITIONS
 * in ledger.ts; nothing else may move an operation between states.
 */
export const STATES = [
    'received',
    'classified',
    'requires_clarification',
    'proposed',
    'awaiting_approval',
    'approved',
    'rejected',
    'booking_attempted',
    'verified',
    'unverified',
    'failed',
    'escalated',
] as const;
export type OperationState = (typeof STATES)[number];

/** A message as the mail API returns it (see mock-apis/specs/mail.yaml `Message`). */
export interface MailMessage {
    id: string;
    threadId: string;
    labelIds: string[];
    snippet: string;
    internalDate: string;
    from: string;
    to: string[];
    cc?: string[];
    subject: string;
    unread?: boolean;
    hasAttachments?: boolean;
}

/** What a classifier (the triage agent, or the rules baseline) decides for one message. */
export interface Classification {
    messageId: string;
    category: Category;
    priority: Priority;
    /** 0..1, the classifier's own confidence */
    confidence: number;
    followUpMeeting: boolean;
    intent: string;
    /** short verbatim quotes from the subject/snippet that support the decision */
    evidence: string[];
    /** which classifier produced it: `llm:<model>` or `rules` */
    source: string;
}

/** The meeting details the scheduler extracts from a message. Missing values stay missing. */
export interface MeetingRequest {
    messageId: string;
    summary?: string;
    attendees?: string[];
    durationMinutes?: number;
    timeZone?: string;
    /** local date `YYYY-MM-DD` the requester asked for, or the first of a range */
    dateFrom?: string;
    dateTo?: string;
    /** a specific requested start time, local `HH:MM`, if one was given */
    preferredTime?: string;
}

export interface Slot {
    start: string; // RFC 3339
    end: string;
}

/** The exact thing an operator approves. Its canonical hash is what the signature covers. */
export interface BookingProposal {
    operationId: string;
    messageId: string;
    calendarId: 'primary';
    summary: string;
    start: string;
    end: string;
    timeZone: string;
    attendees: string[];
    /** whether a confirmation email is part of what is being approved */
    sendConfirmation: boolean;
    createdAt: string;
    expiresAt: string;
}

export interface Approval {
    operationId: string;
    proposalHash: string;
    decision: 'approve' | 'reject';
    operator: string;
    decidedAt: string;
    /** base64 Ed25519 signature over the canonical approval payload */
    signature: string;
}

export type VerificationStatus = 'verified' | 'unverified' | 'mismatch' | 'not_found';
