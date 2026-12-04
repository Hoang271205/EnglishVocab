// Keep a bounded local history; diagnostics must never interrupt a committed answer.
export function recordReviewTiming(
  name: 'review-answer-response' | 'review-answer-feedback',
  start: number,
  success?: boolean,
) {
  try {
    if (performance.getEntriesByName(name).length >= 20)
      performance.clearMeasures(name);
    performance.measure(name, {
      start,
      end: performance.now(),
      ...(success === undefined ? {} : { detail: { success } }),
    });
  } catch {
    // Some browser privacy settings or older User Timing APIs reject measurements.
  }
}
