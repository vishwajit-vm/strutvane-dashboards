---
"@strutvane/dashboards": patch
---

The example "overview" dashboard now shows its widgets to admins: the installer adds admin-only `viewAny`, `view` and `viewScope` rules to the skeleton's `app/policies/user.policy.ts` (which let nobody list users, so the example was empty and its widget URLs answered 404). A `UserPolicy` you wrote yourself is never edited; the installer says what to add.

`node strut remove dashboards` now undoes everything the installer did, including deleting the files it wrote while they are unchanged, so the app still type-checks afterwards. Files you changed or added are kept, and the ones that still import `@strutvane/dashboards` are named.

The README documents `node strut add dashboards` (`node strut install:dashboards` arrives with framework 0.5), says the package is on npm, and explains that the sidebar entry and the `/dashboards/<name>` screen come with RFC-0016.
