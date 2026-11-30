'use strict';

// An error that is safe to show to the user. The router turns it into a JSON response.
class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code || null;
  }
}

module.exports = { HttpError };
