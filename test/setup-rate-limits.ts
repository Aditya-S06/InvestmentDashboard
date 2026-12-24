import { createMemoryWorkRateBackend, setWorkRateBackendForTests } from '@/lib/security/work-rate-limit';

// Explicit, isolated test storage; policy/refill/denial code is shared with production.
setWorkRateBackendForTests(createMemoryWorkRateBackend());
