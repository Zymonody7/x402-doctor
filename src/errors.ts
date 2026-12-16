/**
 * An expected failure of a CLI operation (bad input, network error, missing
 * file) as opposed to a rule failure in a report. The CLI maps this to exit
 * code 2 so scripts can distinguish "the seller has a defect" (1) from
 * "the doctor could not complete the check" (2).
 */
export class DoctorOperationalError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'DoctorOperationalError';
    this.code = code;
  }
}
