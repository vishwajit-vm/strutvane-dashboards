---
'@strutvane/dashboards': patch
---

A widget URL with a parameter named like a built-in object member (for example `?toString=`) now answers 422 with the field error, instead of a 500.
