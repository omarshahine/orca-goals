// Input rejections are recoverable after a corrected tool call. IO failures are not.
export const validationError = message => Object.assign(new Error(message), { code: 'validation_error' })
