---
type: llm
weight: 1
---

The answer states the precedence process environment > `application.yaml` > typed defaults, and recommends `go.yaml.in/yaml/v3` plus explicit `os.LookupEnv` mapping for this simple source set, accepting Viper only if its multi-source machinery is actually needed (and then unmarshalled into the same typed struct, not `viper.Get*` calls throughout code).
