# Worked example

## The request

> Users keep getting locked out. Add a "forgot password" link so they can reset it by email.

Context found in step 1: accounts are identified by email; the web app and a public JSON API share one auth service; the security policy in the repository requires that responses never reveal whether an email has an account; outgoing mail goes through a queue that can be down.

## The criteria set, as recorded in the pull request description

```markdown
### Acceptance criteria

Story: As a user who forgot my password, I want to reset it by email, so that I can sign in again.
Out of scope: changing the password while signed in; SMS reset.

AC-1  When a visitor requests a reset for an email that has an account, the auth service
      shall send one reset email containing a single-use link to that address.
AC-2  When a visitor requests a reset for any email, the auth service shall respond with the
      same message and status ("If an account exists, we sent a link") whether or not the
      email has an account.
AC-3  When a visitor opens a valid reset link and submits a new password that meets the
      password policy, the auth service shall replace the password and sign out every
      existing session of that account.
AC-4  If a reset link is used a second time, then the auth service shall reject it with
      "This link has already been used" and leave the password unchanged.
AC-5  If a reset link is opened more than 30 minutes after it was issued, then the auth
      service shall reject it with "This link has expired" and offer a new request. (A-1)
AC-6  If the new password fails the password policy, then the auth service shall reject it,
      list the failed rules, and keep the link valid.
AC-7  If more than 5 reset requests for one email arrive within 15 minutes, then the auth
      service shall send no further email for that address in that window while still
      returning the AC-2 response. (A-2)
AC-8  If the mail queue is unavailable, then the auth service shall return the AC-2 response
      and retry delivery for up to 10 minutes. (Q-1)
AC-9  Given a user with a pending reset link
      When that user signs in with the old password before using the link
      Then sign-in succeeds and the link still works until it expires
AC-10 The reset page shall let a keyboard-only user reach and operate every control.
AC-11 When the reset page shows a validation error, it shall announce the error to screen
      readers.

### Open questions
Q-1  Is silently retrying acceptable when the mail queue is down, or should the visitor be
     told to try later? Blocks AC-8.

### Assumptions
A-1  Link lifetime is 30 minutes; the request gives none and this matches the session
     policy's shortest timeout.
A-2  Rate limit of 5 requests per 15 minutes; chosen to stop mail flooding without
     blocking a user who mistypes twice.

### Proof
| AC | Level | Seam / planned test | Status |
| --- | --- | --- | --- |
| AC-1 | integration | reset request -> captured outbound mail | planned |
| AC-2 | integration | API response compared for known and unknown email | planned |
| AC-3 | integration | reset confirm, then old session rejected | planned |
| AC-4 | unit | token redemption: second use rejected | planned |
| AC-5 | unit | token redemption with controlled clock at 30:00 and 30:01 | planned |
| AC-6 | unit | password policy rejection keeps token | planned |
| AC-7 | integration | 6 requests within window -> 5 mails captured | planned |
| AC-8 | integration | mail queue stub down -> same response, retry scheduled | planned |
| AC-9 | e2e | forgot-password journey in the browser suite | planned |
| AC-10 | manual | keyboard-only pass on the reset page; expect every control reachable and operable | planned |
| AC-11 | manual | screen-reader pass submitting a weak password; expect each failed rule announced | planned |
```

## Why it is shaped this way

- AC-2 and AC-7 come from the security policy found in context, not from the request: the hidden constraint became criteria.
- AC-1 to AC-8 are EARS sentences; errors use If/then. AC-9 is a cross-step journey, so it is Given/When/Then.
- AC-5 names both sides of the limit in its proof (30:00 accepted, 30:01 rejected), so the boundary is tested, not just the happy value.
- The lifetime and rate limit were not in the request; they are assumptions with reasons, visible for review. The retry behavior changes what users are told, so it is a question instead.
- Each criterion has one proof at the lowest level that observes it; only the journey is end-to-end, and only the accessibility checks are manual, with its expected observation.
