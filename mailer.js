'use strict';

// Password reset codes are delivered from here.
//
// Right now the code is printed in the server terminal, and (when RESET_CODE_IN_RESPONSE=true)
// also returned by the API so the demo works without email.
//
// To send real email, replace the body of this function with a call to your email provider
// (SMTP, SendGrid, Resend, Mailgun...). Nothing else in the app needs to change.
async function sendResetCode(email, code) {
  console.log(`[password reset] code for ${email}: ${code} (valid for 10 minutes)`);
}

module.exports = { sendResetCode };
