"""Service-independent case oracle. Only requests built from the reviewed synthetic manifest."""
from plan import digest, manifest, require


def key(item):
    return {k: item[k] for k in ('pk', 'sk')}


def case_effects(cases):
    # Explicit expectations independent of the API responses and local test double.
    keys = {k: cases[k + '-put']['input']['Item'] for k in ('catalog', 'audit', 'creation', 'directory')}
    keys['balance'] = cases['batch-mixed']['input']['RequestItems'][
        cases['catalog-put']['input']['TableName']][1]['DeleteRequest']['Key']
    keys['visit'] = dict(keys['balance'], sk={'S': 'VISIT#synthetic'})
    capacity = cases['operator-create']['input']['Item']
    keys['capacity'] = key(capacity)
    keys['bulk'] = dict(keys['catalog'], sk={'S': 'LAB-BULK'})
    seed = {k: dict(v, probe={'S': 'seed'}) for k, v in keys.items()}
    changed = {k: dict(v, probe={'S': 'changed'}) for k, v in keys.items()}
    effects = {}

    def add(name, puts=(), edits=(), deletes=()):
        before = {k: seed[k] for k in (*edits, *deletes)}
        after = {k: keys[k] for k in puts}
        after.update({k: changed[k] for k in edits})
        effects[name] = (before, after)

    for k in ('catalog', 'audit', 'creation', 'directory'):
        add(k + '-put', [k])
        add(k + '-update', edits=[k])
        add(k + '-delete', deletes=[k])
    add('batch-mixed', ['catalog'], deletes=['balance'])
    add('batch-mixed-delete', ['directory'], deletes=['creation'])
    add('batch-protected', ['catalog'], deletes=['audit'])
    add('batch-unrelated', ['directory'], deletes=['balance'])
    add('tx-mixed-put', ['directory', 'audit'])
    add('tx-mixed-update', ['directory'], ['creation'])
    add('tx-mixed-delete', ['directory'], deletes=['catalog'])
    add('tx-client', ['directory', 'balance'])
    add('tx-visit', ['visit'], ['balance'])
    add('sql-insert', ['catalog'])
    add('sql-update', edits=['audit'])
    add('sql-delete', deletes=['creation'])
    add('sql-unrelated', edits=['balance'])
    add('sql-batch', ['catalog'], ['balance'])
    add('sql-tx', edits=['balance'], deletes=['audit'])
    for name in ('operator-tx', 'operator-create', 'capacity-other'):
        effects[name] = ({}, {'capacity': capacity})
    for name, k in [('extra', 'capacity'), ('incomplete', 'capacity'), ('wrong-key', 'directory'), ('audit', 'audit')]:
        effects['operator-' + name] = ({}, {k: cases['operator-' + name]['input']['Item']})
    require(effects.keys() == cases.keys() and len(capacity) == 7)
    return keys, seed, effects


def outcome(operation, reply, count=0):
    error = reply.get('Error', {})
    if error:
        code = error['Code']
        if code == 'AccessDeniedException':
            if operation == 'start_bulk_put_items':
                msg = error.get('Message', '').lower()
                require('dynamodb:bulkputitems' in msg and 'explicit deny' in msg and 'resource' in msg,
                        'inconclusive bulk denial')
            return 'deny'
        if code == 'ConditionalCheckFailedException':
            return 'conditional'
        if code == 'PolicyNotFoundException':
            return 'stale'
        return 'error'
    require(reply['ResponseMetadata']['HTTPStatusCode'] == 200 and not reply.get('UnprocessedItems'),
            'partial or failed request')
    if operation == 'batch_execute_statement':
        rows = reply['Responses']
        require(len(rows) == count > 0, 'incomplete statement response')
        if all(r.get('Error', {}).get('Code') == 'AccessDenied' for r in rows):
            return 'deny'
        require(all('Error' not in r for r in rows), 'partial statement failure')
    return 'success'


class Exercise:
    def __init__(self, lab):
        self.lab = lab
        self.plan = lab.plan
        self.state = {}

    def check(self, names=None):
        for name in names or self.keys:
            require(self.lab.get(self.keys[name]) == self.state.get(name), 'strong read mismatch')
        return digest(self.state)

    def reset(self, desired):
        for k in self.state.keys() | desired.keys():
            if self.state.get(k) != desired.get(k):
                self.lab.reset(self.keys[k], desired.get(k))
        self.state = desired.copy()

    def attempt(self, case, expected, effect=None, held=False):
        name = case['name']
        self.lab.controls(case['caller'])
        keys = None if held else (self.state.keys() | (effect or {}).keys() |
                                  self.effects.get(name, ({}, {}))[1].keys())
        before = self.check(keys)
        self.lab.attempt(case['caller'], name, case['command'].replace('-', '_'), case['input'], expected)
        if expected == 'success':
            if held:
                # Only directory-delete is an allowed deletion during a freeze.
                if name == 'directory-delete':
                    self.state.pop('directory')
                self.state.update(effect)
            else:
                self.state = effect.copy()
        after = self.check(keys)
        self.lab.controls(case['caller'])
        self.lab.note('verified', case=name, before=before, after=after)

    def positive(self):
        for name, case in self.cases.items():
            before, after = self.effects[name]
            self.reset(before)
            expected = self.expected(case, False)
            self.attempt(case, expected, after)
        self.writer(False)
        self.reset({})

    def expected(self, case, held):
        if case['caller'] == 'restricted' and case['name'] != 'operator-create':
            return 'deny'
        return case['frozen'] if held else 'success'

    def writer(self, held):
        for op in ('put', 'update', 'delete'):
            for partition in ('catalog', 'directory'):
                case = self.cases[partition + '-' + op]
                before, after = self.effects[case['name']]
                if not held:
                    self.reset(before)
                for tx in (False, True):
                    request = case['input']
                    command = case['command']
                    if tx:
                        request = {'TransactItems': [{op.title(): request}]}
                        command = 'transact-write-items'
                    success = tx and partition == 'catalog' and not held
                    self.attempt(dict(name='writer-' + partition + '-' + command + '-' + op,
                                      command=command, input=request, caller='writer'),
                                 'success' if success else 'deny', after, held)
        # Probe both additional writer Put grants in one protected transaction.
        effect = {k: self.keys[k] for k in ('creation', 'audit')}
        if not held:
            self.reset({})
        self.attempt(dict(name='writer-metadata', command='transact-write-items', caller='writer',
                          input={'TransactItems': [{'Put': self.cases[k + '-put']['input']} for k in effect]}),
                     'deny' if held else 'success', effect, held)

    def lifecycle(self, role, prior):
        table, run_tags = self.lab.binding()
        data = manifest(self.plan, table, run_tags, self.lab.user_id(role), prior)
        self.lab.note('manifest', hash=digest(data), policy=digest(data['policy']), operator=role)
        self.cases = {x['name']: dict(x, caller=role if x['caller'] == 'operator' else 'probe')
                      for x in data['cases']}
        self.keys, seed, self.effects = case_effects(self.cases)
        if not self.lab.state.get('uploaded'):
            self.lab.upload(self.keys['bulk'])
            self.lab.save(uploaded=True)
        if role == 'restricted':
            case = self.cases['operator-create']
            self.cases['return-old'] = dict(case, name='return-old', input=dict(case['input'], ReturnValues='ALL_OLD'))
            self.effects['return-old'] = self.effects['operator-create']
        self.check()
        self.positive()
        self.lab.bulk(self.keys['bulk'], False)
        self.reset({k: seed[k] for k in ('audit', 'creation', 'balance')})
        self.check()
        self.lab.freeze(data['policy'], prior)
        self.lab.bulk(self.keys['bulk'], True)
        self.writer(True)
        for name, case in self.cases.items():
            # Check the restricted return path while CAPACITY is still absent.
            if name == 'return-old':
                continue
            if name == 'operator-create' and role == 'restricted':
                self.attempt(self.cases['return-old'], 'deny', held=True)
            self.attempt(case, self.expected(case, True), self.effects[name][1], True)
        self.attempt(self.cases['operator-create'], 'conditional', held=True)
        self.lab.restore()
        self.positive()

    def run(self):
        self.lab.scan(False)
        self.lifecycle('operator', None)
        self.lab.change(self.plan.prior)
        self.lab.scan(True)
        self.lifecycle('operator', self.plan.prior)
        self.lab.scan(True)
        self.lab.change(None)
        self.lab.scan(False)
        self.lifecycle('restricted', None)
