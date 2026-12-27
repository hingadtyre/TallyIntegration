# Let Viewers issue their own quotations

Shop staff need to give customers a numbered offer without waiting for the owner. Issuing a quotation preserves a PDF but makes no Tally transaction or marketplace change. This extends the [hosted Viewer role](0014-hosted-own-account-pilot.md) for quotations. [Documents](../design/architecture.md#documents) uses the same creator information for files and folders.

Record the signed-in username and role when the draft receives its number. The owner can finish a staff draft without taking credit for starting it. A duplicate has its own number and creator. Keep earlier drafts under owner control because there is no reliable way to identify their creators.

The shop uses individual logins. Resetting a password preserves access to that login’s drafts. Reusing a staff login for another person would also transfer that access, so give each person a distinct login.
