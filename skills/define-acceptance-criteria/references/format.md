# Format

```markdown
### Acceptance criteria

Story: As a user who forgot my password, I want to reset it by email, so that I can sign in again.
Out of scope: changing the password while signed in; SMS reset.

AC-1  Given an email that has an account
      When a visitor requests a reset
      Then one email with a single-use link is sent to that address
AC-2  When a visitor requests a reset for any email, the auth service shall return the same
      message and status, whether or not the email has an account.
AC-3  If a reset link is opened more than 30 minutes after it was issued, then the auth
      service shall reject it with "This link has expired" and keep the password. (A-1)
AC-4  If the mail queue is unavailable, then the auth service shall return the AC-2 response
      and retry delivery for up to 10 minutes. (Q-1)
AC-5  When a user signs in with a valid password, the auth service shall continue to accept it
      while a reset link is pending.

### Open questions
Q-1  Is a silent retry acceptable, or should the visitor be told to try later? Blocks AC-4.

### Assumptions
A-1  Links last 30 minutes: the request gives no value and this matches the session policy.

### Proof
| AC | Level | Seam / planned test | Status |
| --- | --- | --- | --- |
| AC-1 | e2e | `password_reset.feature`: reset email is sent | planned |
| AC-2 | integration | response compared for known and unknown email | planned |
| AC-3 | unit | redemption with a controlled clock at 30:00 and 30:01 | planned |
| AC-4 | integration | queue down: same response, retry scheduled | planned |
| AC-5 | integration | sign-in with a pending link | planned |
```

AC-2 comes from the repository's privacy policy, not from the request. Look for constraints
like that one before calling the set complete.
