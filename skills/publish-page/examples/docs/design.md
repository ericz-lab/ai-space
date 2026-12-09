## 整体结构

排班 v2 是一个独立服务，读 HR 系统的员工和合同数据，把确认后的班表推回 HR 系统。店长用网页端，员工用小程序。

![排班 v2 的组成：店长网页、员工小程序、排班服务和 HR 系统](images/architecture.svg "排班 v2 结构图")

生成初稿分三步：

1. **收集约束**：本周的班次需求、每个人的请假、技能证书和合同工时上限。
2. **求解**：先满足硬约束（请假、证书、工时），再尽量满足软约束（员工偏好、公平轮换晚班）。
3. **出初稿**：无法满足的需求单独列出来，交给店长决定，而不是悄悄留空。

## 数据模型

核心只有三张表。`shift` 是门店某天的一个班次，`assignment` 把人放进班次，`rule` 记录门店自己的额外规则。

```sql
create table shift (
  id          bigint primary key,
  store_id    int not null,
  day         date not null,
  starts_at   time not null,
  ends_at     time not null,
  role        text not null,          -- barista | cashier | supervisor
  headcount   int  not null default 1
);

create table assignment (
  shift_id    bigint references shift(id),
  employee_id int not null,
  source      text not null,          -- draft | manager | swap
  primary key (shift_id, employee_id)
);
```

## 冲突检查

每次店长改动一个格子，前端都会调用检查接口；发布前服务端再完整检查一遍。检查函数是纯函数，方便单独测试：

```ts
type Conflict = { kind: "leave" | "back-to-back" | "over-hours" | "no-certified"; employee?: number; shift: number };

export function check(week: Week, people: Person[]): Conflict[] {
  const out: Conflict[] = [];
  for (const s of week.shifts) {
    const crew = week.assigned(s.id);
    if (s.role === "supervisor" && !crew.some((p) => p.certified)) out.push({ kind: "no-certified", shift: s.id });
    for (const p of crew) {
      if (p.onLeave(s.day)) out.push({ kind: "leave", employee: p.id, shift: s.id });
      if (week.hours(p.id) > p.contractHours) out.push({ kind: "over-hours", employee: p.id, shift: s.id });
    }
  }
  return out;
}
```

> [!WARNING] 连续晚班
> 「晚班后接早班」间隔不足 11 小时也算冲突。这条规则各地要求不同，默认 11 小时，门店可以在 `rule` 表里调高，不能调低。

## 接口

| 方法 | 路径 | 说明 | 谁会调用 | 鉴权 | 备注 |
|---|---|---|---|---|---|
| `GET` | `/stores/:id/weeks/:week` | 一周的班次和排班 | 网页端、小程序 | 店长或本店员工 | 员工只看到自己的班 |
| `POST` | `/stores/:id/weeks/:week/draft` | 生成初稿 | 网页端 | 店长 | 覆盖未确认的初稿，已改动的格子保留 |
| `POST` | `/stores/:id/weeks/:week/check` | 检查冲突 | 网页端 | 店长 | 只读，不写库 |
| `POST` | `/stores/:id/weeks/:week/publish` | 发布并推送 HR | 网页端 | 店长 | 有冲突时拒绝，返回冲突列表 |
| `POST` | `/swaps` | 发起换班 | 小程序 | 员工 | 需要对方和店长都同意 |
