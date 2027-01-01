---
'@strutvane/dashboards': patch
---

A dashboard page load no longer trips the dashboard rate limit. One user could have only two widget computations in flight, and every further request was refused with 429 ("Too many dashboard requests"), but a page asks for all its widgets at once. Now one user still runs at most two computations at once, and the rest wait their turn (within `timeoutMs`, and given up when the browser goes away). Only more than 50 waiting computations answer 429 (#20).
