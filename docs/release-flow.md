## Detailed Release Flow

```mermaid
flowchart TD

    START([Developer starts release])

    %% SECTION 1: LOCAL RELEASE PREPARATION
    subgraph LOCAL["1. Local Release Preparation - scripts/release.mjs"]
        direction TD

        A["npm run release -- patch / minor / major"]
        B["Resolve repository root"]
        C["Scan packages/ directories"]
        D["Find packages containing package.json"]
        E{"Is package private?"}
        F["Exclude private package"]
        G["Include publishable package"]
        H["Run order(dirs)"]
        I["Create package name to directory map"]
        J["Find internal dependencies"]
        K["Visit dependencies recursively"]
        L{"Dependency cycle found?"}
        M["Stop with dependency cycle error"]
        N["Add dependencies before dependent package"]
        O["Create dependency-first package order"]
        P{"Working tree clean?"}
        Q["Stop with error"]
        R["Read current package versions"]
        S{"All package versions equal?"}
        T["Stop: packages out of lockstep"]
        U["Calculate next version using next()"]
        V{"Target tag already exists?"}
        W["Stop: tag already exists"]
        X["Update package.json versions"]
        Y["Update internal dependency ranges to ^newVersion"]
        Z["Update package-lock.json"]
        AA["Create Git commit"]
        AB["Create annotated version tag"]
        AC([Local release preparation complete])

        A --> B --> C --> D --> E
        E -->|Yes| F --> H
        E -->|No| G --> H
        H --> I --> J --> K --> L
        L -->|Yes| M
        L -->|No| N --> O --> P
        P -->|No| Q
        P -->|Yes| R --> S
        S -->|No| T
        S -->|Yes| U --> V
        V -->|Yes| W
        V -->|No| X --> Y --> Z --> AA --> AB --> AC
    end

    START --> A

    AC --> PUSH["Developer runs git push --follow-tags"]

    %% SECTION 2: RELEASE VALIDATION AND NPM PUBLISHING
    subgraph PUBLISH["2. Release Validation and npm Publishing - release.yml / publish job"]
        direction TD

        A2["Release workflow starts"]
        B2["Checkout tagged commit"]
        C2["Set up Node.js 24 and npm registry"]
        D2["Install latest npm"]
        E2["Run npm ci"]
        F2["Run release.mjs verify with tag"]
        G2{"Tag provided and versions match?"}
        H2["Stop with verification error"]
        I2["Check internal dependency ranges"]
        J2{"All internal ranges equal ^version?"}
        K2["Stop with dependency range error"]
        L2["Run npm run format:check"]
        M2["Run npm run typecheck"]
        N2["Run Vitest excluding live-* tests"]
        O2["Run npm pack --dry-run"]
        P2["Get workspace package directories"]
        Q2["Loop through packages"]
        R2["Read package name and version"]
        S2{"Already published on npm?"}
        T2["Skip existing package version"]
        U2["npm publish -w directory --access public"]
        V2{"More packages?"}
        W2["Create GitHub Release using gh release create"]
        X2["Generate release notes"]
PUB_DONE([Publish job completes])
        A2 --> B2 --> C2 --> D2 --> E2 --> F2 --> G2
        G2 -->|No| H2
        G2 -->|Yes| I2 --> J2
        J2 -->|No| K2
        J2 -->|Yes| L2 --> M2 --> N2 --> O2 --> P2 --> Q2 --> R2 --> S2
        S2 -->|Yes| T2 --> V2
        S2 -->|No| U2 --> V2
        V2 -->|Yes| Q2
V2 -->|No| W2 --> X2 --> PUB_DONE
    end

    PUSH --> TRIGGER{"Matching tag pushed or workflow manually triggered?"}
    TRIGGER -->|Yes| A2
    TRIGGER -->|No| WAIT["Workflow does not start from this tag push"]

    %% SECTION 3: DOCKER IMAGE PUBLISHING
    subgraph IMAGES["3. Docker Image Publishing - images job"]
        direction TD

        A3["Images job starts after publish succeeds"]
        B3["Expand matrix configurations"]
        C3["Agent runtime: packages/cli"]
        D3["Sandbox: packages/sandbox"]
        E3["Read CLI package version"]
        F3["Read sandbox Dockerfile label"]
        G3{"Sandbox base label exists?"}
        H3["Use base-N as sandbox image tag"]
        I3["Keep package version as image tag"]
        J3["Construct GHCR image name"]
        K3["Check required npm package tarballs"]
        L3{"Required tarballs accessible?"}
        M3["Wait 10 seconds and retry"]
        N3{"120 attempts reached?"}
        O3["Fail this image job"]
        P3["Set up QEMU"]
        Q3["Set up Docker Buildx"]
        R3["Log in to GHCR"]
        S3{"Dockerfile exists?"}
        T3["Skip image"]
        U3{"Image tag already exists?"}
        V3["Skip existing image"]
        W3["Build linux/amd64 and linux/arm64 images"]
        X3["Push image to GHCR"]
        Y3([Image processing complete])

        A3 --> B3
        B3 --> C3
        B3 --> D3
        C3 --> E3
        D3 --> E3
        E3 --> F3 --> G3
        G3 -->|Yes| H3 --> J3
        G3 -->|No| I3 --> J3
        J3 --> K3 --> L3
        L3 -->|Yes| P3
        L3 -->|No| M3 --> N3
        N3 -->|No| K3
        N3 -->|Yes| O3
        P3 --> Q3 --> R3 --> S3
        S3 -->|No| T3 --> Y3
        S3 -->|Yes| U3
        U3 -->|Yes| V3 --> Y3
        U3 -->|No| W3 --> X3 --> Y3
    end

PUB_DONE --> A3
    %% FINAL OUTCOMES
    Y3 --> DONE([Release processing complete])

    M --> FAILURE([Release preparation failed])
    Q --> FAILURE
    T --> FAILURE
    W --> FAILURE
    H2 --> FAILURE
    K2 --> FAILURE
    O3 --> IMAGEFAIL([Image job failed])

    classDef process fill:#07345a,stroke:#25618c,color:#d8eaff
    classDef decision fill:#102b40,stroke:#39769e,color:#d8eaff
    classDef error fill:#542323,stroke:#a34b4b,color:#ffffff
    classDef terminal fill:#174b37,stroke:#3c9870,color:#ffffff

    class A,B,C,D,F,G,H,I,J,K,N,O,R,U,X,Y,Z,AA,AB,A2,B2,C2,D2,E2,F2,I2,L2,M2,N2,O2,P2,Q2,R2,T2,U2,W2,X2,A3,B3,C3,D3,E3,F3,H3,I3,J3,K3,M3,P3,Q3,R3,T3,V3,W3,X3 process

    class E,L,P,S,V,G2,J2,S2,V2,TRIGGER,G3,L3,N3,S3,U3 decision

    class M,Q,T,W,H2,K2,O3 error

    class START,AC,PUB_DONE,Y3,DONE,FAILURE,IMAGEFAIL,WAIT terminal
```
