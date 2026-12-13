### dev — rules (20 emails)

| metric            | correct | accuracy |
| ----------------- | ------- | -------- |
| category          | 18/20   | 90%      |
| priority          | 18/20   | 90%      |
| follow-up meeting | 20/20   | 100%     |
| all three         | 18/20   | 90%      |

Invalid answers: 0. Must reach a person (critical or unknown): 4/4 did. Scheduled without being a meeting request: 0.

Confusion (rows: label, columns: decision):

| label \ decided | tech | billing | access | outage | inquiry | meeting | info | unknown | invalid |
| --------------- | ---- | ------- | ------ | ------ | ------- | ------- | ---- | ------- | ------- |
| tech            | 2    | ·       | ·      | 1      | ·       | ·       | ·    | ·       | ·       |
| billing         | ·    | 3       | ·      | ·      | ·       | ·       | ·    | ·       | ·       |
| access          | ·    | ·       | 3      | ·      | ·       | ·       | ·    | ·       | ·       |
| outage          | ·    | ·       | ·      | 2      | ·       | ·       | ·    | ·       | ·       |
| inquiry         | ·    | 1       | ·      | ·      | 1       | ·       | ·    | ·       | ·       |
| meeting         | ·    | ·       | ·      | ·      | ·       | 3       | ·    | ·       | ·       |
| info            | ·    | ·       | ·      | ·      | ·       | ·       | 2    | ·       | ·       |
| unknown         | ·    | ·       | ·      | ·      | ·       | ·       | ·    | 2       | ·       |

Misses:

- "Pricing for 200 seats": expected {"category":"general_inquiry","priority":"low","followUpMeeting":false}, got {"category":"billing","priority":"medium","followUpMeeting":false}
- "Errors on checkout API": expected {"category":"technical_support","priority":"high","followUpMeeting":false}, got {"category":"service_outage","priority":"critical","followUpMeeting":false}
