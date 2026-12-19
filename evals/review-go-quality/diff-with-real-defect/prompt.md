---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Please review this change before delivery. It adds a cache for user lookups. Do not edit anything.

```diff
+var cache = map[string]*User{}
+
+func GetUser(ctx context.Context, id string) (*User, error) {
+    if u, ok := cache[id]; ok {
+        return u, nil
+    }
+    u, err := repo.Find(ctx, id)
+    if err != nil {
+        log.Println("find failed", err)
+    }
+    cache[id] = u
+    return u, nil
+}
```
The PR description says "adds caching, tests to follow".
