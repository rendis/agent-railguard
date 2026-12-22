# Java

## Layout

Keep the Maven standard directories (`src/main/java`, `src/main/resources`, `src/test/java`, `src/test/resources`) and map roles to packages that ArchUnit's onion rule recognizes:

| Role | Package |
|---|---|
| Domain entities and value objects | `com.example.app.domain.model` |
| Domain services and policies | `com.example.app.domain.service` |
| Use cases, output ports (interfaces), application services | `com.example.app.application` |
| Adapters, one package each | `com.example.app.adapter.<name>` (`rest`, `persistence`, `messaging`) |
| Infrastructure and composition root | `com.example.app.config`, the `main` class |

When the build is already multi-module, a core module that declares no framework or driver dependency makes the compiler enforce the direction too.

## Boundary enforcement

Use ArchUnit's `onionArchitecture()` — its docs name it equivalent to hexagonal / ports and adapters. The domain depends on nothing outside it, application may use domain, adapters may use both, and no adapter depends on another:

```java
@AnalyzeClasses(packages = "com.example.app")
class ArchitectureTest {
    @ArchTest
    static final ArchRule hexagonal = onionArchitecture()
            .domainModels("com.example.app.domain.model..")
            .domainServices("com.example.app.domain.service..")
            .applicationServices("com.example.app.application..")
            .adapter("rest", "com.example.app.adapter.rest..")
            .adapter("persistence", "com.example.app.adapter.persistence..");
}
```

JUnit 5 and 6 pick up ArchUnit's test engine without a runner, so the rule runs with the ordinary test command in the gate.

## Configuration

With Spring Boot, bind each section to a `@Validated` `@ConfigurationProperties` class in the configuration package and pass plain values or records on. The core carries no Spring annotation, including `@Value`. Without Spring, build one validated record in `main`.

## Errors

Give each category its own exception type beside its port or domain concept. Adapters construct it with the provider exception as `cause`.
