import { callApi } from '../app/api';

/** Stores a request and notifies the owner. */
export const sendQuoteRequest = (request: Record<string, unknown>) => callApi('quote-request', request);
