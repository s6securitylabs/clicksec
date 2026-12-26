---
'@hyperdx/api': patch
'@hyperdx/app': patch
'@hyperdx/common-utils': patch
---

**Before you upgrade an existing installation:** if you may want to go back to
an earlier release, set `CLICKSEC_KEEP_OLD_PASSWORD_HASHES=true` for the `app`
container first. Without it, people who sign in after the upgrade cannot sign in
on the earlier release, which does not know the new form. Remove the setting
once you no longer want to go back. docs/operations.md says what to do if you
went back without it.

Passwords are now stored as scrypt hashes, at a cost that OWASP recommends
(#98). Passwords that people already have keep working, and their hashes are
replaced at the next sign-in. The method and cost are stored with each hash.
When too many people sign in at the same moment, the API answers "busy" for a
moment.

After 10 failed sign-ins for one address in two minutes, or 100 from one sender,
further tries have to wait. If you run a proxy in front, set
`CLICKSEC_TRUSTED_PROXIES`; see docs/operations.md.

Everybody can now change their own password and make a new access key, under
Team settings, My account. A password change signs the person out everywhere
else.
