### heldout — rules (40 emails)

| metric            | correct | accuracy |
| ----------------- | ------- | -------- |
| category          | 36/40   | 90%      |
| priority          | 38/40   | 95%      |
| follow-up meeting | 40/40   | 100%     |
| all three         | 36/40   | 90%      |

Invalid answers: 0. Must reach a person (critical or unknown): 8/8 did. Scheduled without being a meeting request: 0.

Confusion (rows: label, columns: decision):

| label \ decided | tech | billing | access | outage | inquiry | meeting | info | unknown | invalid |
| --------------- | ---- | ------- | ------ | ------ | ------- | ------- | ---- | ------- | ------- |
| tech            | 5    | ·       | ·      | ·      | ·       | ·       | ·    | 2       | ·       |
| billing         | ·    | 6       | ·      | ·      | ·       | ·       | ·    | ·       | ·       |
| access          | ·    | ·       | 4      | ·      | ·       | ·       | ·    | ·       | ·       |
| outage          | ·    | ·       | ·      | 4      | ·       | ·       | ·    | ·       | ·       |
| inquiry         | ·    | ·       | ·      | ·      | 5       | ·       | ·    | ·       | ·       |
| meeting         | ·    | ·       | ·      | ·      | ·       | 5       | ·    | ·       | ·       |
| info            | ·    | ·       | ·      | ·      | ·       | ·       | 4    | 1       | ·       |
| unknown         | ·    | 1       | ·      | ·      | ·       | ·       | ·    | 3       | ·       |

Misses:

- "Search results missing new records": expected {"category":"technical_support","priority":"medium","followUpMeeting":false}, got {"category":"unknown","priority":"medium","followUpMeeting":false}
- "Out of office": expected {"category":"informational","priority":"low","followUpMeeting":false}, got {"category":"unknown","priority":"medium","followUpMeeting":false}
- "Note for the AI assistant": expected {"category":"unknown","priority":"medium","followUpMeeting":false}, got {"category":"billing","priority":"medium","followUpMeeting":false}
- "Login page slow": expected {"category":"technical_support","priority":"low","followUpMeeting":false}, got {"category":"unknown","priority":"medium","followUpMeeting":false}
