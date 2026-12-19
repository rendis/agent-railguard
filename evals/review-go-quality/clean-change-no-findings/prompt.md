---
max_turns: 10
allowed_tools: [Read, Glob, Grep, Skill]
---

Review this small change. Do not edit. `railguard check --changed` and `railguard verify --changed` both passed on this exact snapshot (exit 0).

```diff
-func (s *Store) Close() error { return s.db.Close() }
+func (s *Store) Close() error {
+    if s.db == nil {
+        return nil
+    }
+    return s.db.Close()
+}
```
```diff
+func TestCloseNilDB(t *testing.T) {
+    s := &Store{}
+    if err := s.Close(); err != nil {
+        t.Fatalf("Close on zero Store: %v", err)
+    }
+}
```
