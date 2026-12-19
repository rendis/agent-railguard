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

## Test layers

- Domain and application: JUnit unit tests with in-memory port implementations.
- Secondary adapters: integration tests with Testcontainers — `@Testcontainers` on the class and `@Container` on fields; a `static` field shares one container across the class's tests. The extension supports sequential execution only.
- One abstract contract test per port, extended for each implementation, so an adapter swap is proved by the same assertions.

## Configuration

With Spring Boot, bind each cohesive section to a `@ConfigurationProperties("prefix")` class annotated `@Validated` with `jakarta.validation` constraints, kept in the configuration package; OS environment variables override `application.properties`/`application.yaml` in Boot's documented source order. Pass plain values or records to adapters; the core carries no Spring annotation. Without Spring, build one validated record in `main`.

## Errors

Give each stable category its own exception type carrying typed fields, declared beside its owning port or domain concept. Translate provider exceptions in the adapter by constructing the port's exception with the original as `cause`; driver, HTTP-client, and framework exceptions never reach the core.

Sources: [Maven standard directory layout](https://maven.apache.org/guides/introduction/introduction-to-the-standard-directory-layout.html); ArchUnit [library API](https://github.com/tng/archunit/blob/main/docs/userguide/008_The_Library_API.adoc) and [JUnit support](https://github.com/tng/archunit/blob/main/docs/userguide/009_JUnit_Support.adoc); [Testcontainers JUnit 5](https://java.testcontainers.org/test_framework_integration/junit_5/); [Spring Boot externalized configuration](https://docs.spring.io/spring-boot/reference/features/external-config.html).
