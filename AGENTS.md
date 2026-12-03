# Notes release versioning

- Use patch versions for small fixes: after iOS 1.4, use 1.4.1, 1.4.2, and so on.
- Increase the minor version for larger feature updates, for example 1.5. Use a major version change for a major release.
- Keep the already submitted iOS 1.4 (build 1.17) unchanged. Apply this rule to future releases.
- Treat the public release version and the platform build number separately. Continue increasing build numbers as required by the relevant store.
- Apply patch numbering within each platform's existing version series; do not reset Android or desktop to the iOS version.
- Keep release manifests, native project version fields, and store metadata consistent for each platform. Verify them before building and uploading.
