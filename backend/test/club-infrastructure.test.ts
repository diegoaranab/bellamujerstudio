import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { BellaMujerApiStack } from '../lib/bella-mujer-api-stack';

describe('Club infrastructure', () => {
  const stack = new BellaMujerApiStack(new cdk.App(), 'ClubInfrastructureTest');
  const template = Template.fromStack(stack);

  it('creates a separate retained on-demand Club table with base keys only', () => {
    const output = template.findOutputs('ClubTableName').ClubTableName;
    expect(output).toBeDefined();
    const logicalId = output.Value.Ref as string;
    const table = template.findResources('AWS::DynamoDB::Table')[logicalId];
    expect(table).toMatchObject({
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' }
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' }
        ]
      }
    });
    expect(table.Properties.GlobalSecondaryIndexes).toBeUndefined();
    expect(table.Properties.LocalSecondaryIndexes).toBeUndefined();
    expect(table.Properties.StreamSpecification).toBeUndefined();
    expect(table.Properties.TimeToLiveSpecification).toBeUndefined();
    expect(template.findOutputs('GiftCardsTableName').GiftCardsTableName.Value.Ref).not.toBe(logicalId);
  });

  it('creates exactly one isolated retained access table with TTL and no indexes', () => {
    template.resourceCountIs('AWS::DynamoDB::Table', 3);
    const accessLogicalId = template.findOutputs('ClubAccessTableName')
      .ClubAccessTableName.Value.Ref as string;
    const clubLogicalId = template.findOutputs('ClubTableName').ClubTableName.Value.Ref as string;
    const giftCardsLogicalId = template.findOutputs('GiftCardsTableName')
      .GiftCardsTableName.Value.Ref as string;
    const tables = template.findResources('AWS::DynamoDB::Table');
    const accessTable = tables[accessLogicalId];

    expect(accessLogicalId).not.toBe(clubLogicalId);
    expect(accessLogicalId).not.toBe(giftCardsLogicalId);
    expect(accessTable).toMatchObject({
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
      Properties: {
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' }
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' }
        ],
        TimeToLiveSpecification: {
          AttributeName: 'expiresAtEpoch',
          Enabled: true
        }
      }
    });
    expect(accessTable.Properties.GlobalSecondaryIndexes).toBeUndefined();
    expect(accessTable.Properties.LocalSecondaryIndexes).toBeUndefined();
    expect(accessTable.Properties.StreamSpecification).toBeUndefined();
    expect(tables[clubLogicalId].Properties.TimeToLiveSpecification).toBeUndefined();
    expect(tables[giftCardsLogicalId].Properties.TimeToLiveSpecification).toBeUndefined();
  });

  it('keeps administrator access isolated and its three routes Cognito protected', () => {
    const accessLogicalId = template.findOutputs('ClubAccessTableName')
      .ClubAccessTableName.Value.Ref as string;
    const clubLogicalId = template.findOutputs('ClubTableName')
      .ClubTableName.Value.Ref as string;
    const functions = Object.values(template.findResources('AWS::Lambda::Function'));
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route'));
    const [authorizerLogicalId] = Object.entries(
      template.findResources('AWS::ApiGatewayV2::Authorizer')
    ).find(([, resource]) => resource.Properties.AuthorizerType === 'JWT')!;

    expect(functions).toHaveLength(19);
    expect(routes).toHaveLength(23);
    const accessFunctions = functions.filter((lambdaFunction) =>
      lambdaFunction.Properties.Description ===
        'Manages Club member access for authenticated administrators'
    );
    expect(accessFunctions).toHaveLength(1);
    expect(accessFunctions[0].Properties.Environment.Variables).toMatchObject({
      CLUB_ACCESS_TABLE_NAME: { Ref: accessLogicalId },
      CLUB_TABLE_NAME: { Ref: clubLogicalId },
      CLUB_STUDIO_ID: 'bella-mujer'
    });
    for (const lambdaFunction of functions.filter((value) =>
      !accessFunctions.includes(value) && ![
        'Enrolls and authenticates Bella Mujer Club members',
        'Revokes Bella Mujer Club member sessions',
        'Authorizes Bella Mujer Club member sessions'
      ].includes(value.Properties.Description)
    )) {
      expect(lambdaFunction.Properties.Environment?.Variables?.CLUB_ACCESS_TABLE_NAME).toBeUndefined();
    }

    const routesByKey = Object.fromEntries(
      routes.map((route) => [route.Properties.RouteKey, route.Properties])
    );
    for (const routeKey of [
      'GET /admin/club/clients/{id}/access',
      'POST /admin/club/clients/{id}/access/invitation',
      'POST /admin/club/clients/{id}/access/reset'
    ]) {
      expect(routesByKey[routeKey]).toMatchObject({
        AuthorizationType: 'JWT',
        AuthorizerId: { Ref: authorizerLogicalId },
        AuthorizationScopes: ['openid']
      });
    }
    for (const routeKey of [
      'POST /club/access/enroll', 'POST /club/access/login', 'POST /club/access/logout'
    ]) expect(routesByKey[routeKey]).toMatchObject({ AuthorizationType: 'NONE' });
    expect(template.findResources('AWS::Lambda::Permission')).toBeDefined();
    expect(template.findResources('AWS::ApiGatewayV2::Authorizer')).toHaveProperty(
      authorizerLogicalId
    );

    const accessRole = accessFunctions[0].Properties.Role['Fn::GetAtt'][0];
    const accessStatements = policies.flatMap((policy) =>
      policy.Properties.Roles.some((role: { Ref?: string }) => role.Ref === accessRole)
        ? policy.Properties.PolicyDocument.Statement
        : []
    ).filter((statement: { Action?: string | string[] }) => {
      const actions = typeof statement.Action === 'string' ? [statement.Action] : statement.Action ?? [];
      return actions.some((action) => action.startsWith('dynamodb:'));
    });
    expect(accessStatements).toEqual(expect.arrayContaining([
      {
        Action: 'dynamodb:GetItem', Effect: 'Allow',
        Resource: [{ 'Fn::GetAtt': [clubLogicalId, 'Arn'] }]
      },
      {
        Action: 'dynamodb:GetItem', Effect: 'Allow',
        Resource: [{ 'Fn::GetAtt': [accessLogicalId, 'Arn'] }]
      },
      {
        Action: ['dynamodb:PutItem', 'dynamodb:DeleteItem'],
        Condition: {
          'ForAnyValue:StringEquals': {
            'dynamodb:EnclosingOperation': ['TransactWriteItems']
          }
        },
        Effect: 'Allow', Resource: { 'Fn::GetAtt': [accessLogicalId, 'Arn'] }
      }
    ]));
    const serializedStatements = JSON.stringify(accessStatements);
    for (const forbidden of [
      'dynamodb:Scan', 'dynamodb:Query', 'dynamodb:UpdateItem',
      'dynamodb:BatchWriteItem', 'secretsmanager:'
    ]) expect(serializedStatements).not.toContain(forbidden);
    const clubWriteStatement = accessStatements.find((statement) =>
      JSON.stringify(statement.Resource).includes(clubLogicalId) &&
      JSON.stringify(statement.Action).includes('PutItem')
    );
    expect(clubWriteStatement).toBeUndefined();
  });

  it('creates a retained generated pepper secret and isolates member-auth IAM', () => {
    const accessLogicalId = template.findOutputs('ClubAccessTableName')
      .ClubAccessTableName.Value.Ref as string;
    const secrets = template.findResources('AWS::SecretsManager::Secret');
    expect(Object.keys(secrets)).toHaveLength(2);
    const [secretLogicalId, secret] = Object.entries(secrets).find(([, value]) =>
      value.Properties.Description === 'Bella Mujer Club PIN HMAC pepper'
    )!;
    expect(secret).toMatchObject({
      DeletionPolicy: 'Retain', UpdateReplacePolicy: 'Retain',
      Properties: {
        Description: 'Bella Mujer Club PIN HMAC pepper',
        GenerateSecretString: { ExcludePunctuation: true, PasswordLength: 64 }
      }
    });
    expect(JSON.stringify(template.toJSON().Outputs ?? {})).not.toContain(secretLogicalId);

    const functions = Object.values(template.findResources('AWS::Lambda::Function'));
    const credential = functions.find((value) => value.Properties.Description ===
      'Enrolls and authenticates Bella Mujer Club members');
    const logout = functions.find((value) => value.Properties.Description ===
      'Revokes Bella Mujer Club member sessions');
    expect(credential).toBeDefined();
    expect(logout).toBeDefined();
    expect(credential!.Properties).toMatchObject({ MemorySize: 512, Timeout: 15 });
    expect(credential!.Properties.Environment.Variables).toMatchObject({
      CLUB_ACCESS_TABLE_NAME: { Ref: accessLogicalId },
      CLUB_PIN_PEPPER_SECRET_ARN: { Ref: secretLogicalId },
      CLUB_PIN_PEPPER_VERSION: 'v1'
    });
    expect(logout!.Properties.Environment.Variables).toMatchObject({
      CLUB_ACCESS_TABLE_NAME: { Ref: accessLogicalId }
    });
    expect(logout!.Properties.Environment.Variables.CLUB_PIN_PEPPER_SECRET_ARN).toBeUndefined();

    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const statementsFor = (lambdaFunction: typeof credential) => {
      const role = lambdaFunction!.Properties.Role['Fn::GetAtt'][0];
      return policies.flatMap((policy) => policy.Properties.Roles.some(
        (candidate: { Ref?: string }) => candidate.Ref === role
      ) ? policy.Properties.PolicyDocument.Statement : []);
    };
    const credentialStatements = statementsFor(credential);
    expect(credentialStatements).toEqual(expect.arrayContaining([
      {
        Action: 'dynamodb:GetItem', Effect: 'Allow',
        Resource: [{ 'Fn::GetAtt': [accessLogicalId, 'Arn'] }]
      },
      {
        Action: 'dynamodb:PutItem',
        Condition: { 'ForAnyValue:StringEquals': {
          'dynamodb:EnclosingOperation': ['TransactWriteItems']
        } },
        Effect: 'Allow', Resource: { 'Fn::GetAtt': [accessLogicalId, 'Arn'] }
      },
      {
        Action: 'secretsmanager:GetSecretValue', Effect: 'Allow',
        Resource: { Ref: secretLogicalId }
      }
    ]));
    const logoutStatements = statementsFor(logout);
    expect(JSON.stringify(logoutStatements)).not.toContain('secretsmanager:');
    const secretReaders = functions.filter((lambdaFunction) =>
      JSON.stringify(statementsFor(lambdaFunction)).includes('secretsmanager:GetSecretValue')
    );
    expect(secretReaders).toEqual(expect.arrayContaining([credential]));
    expect(secretReaders).toHaveLength(2);
    expect(JSON.stringify(template.toJSON().Outputs ?? {})).not.toContain('MemberClubHistoryCursorSecret');

    const stage = Object.values(template.findResources('AWS::ApiGatewayV2::Stage'))[0];
    expect(stage.Properties.RouteSettings).toEqual({
      'POST /club/access/enroll': { ThrottlingBurstLimit: 3, ThrottlingRateLimit: 1 },
      'POST /club/access/login': { ThrottlingBurstLimit: 5, ThrottlingRateLimit: 2 }
    });
    const routes = template.findResources('AWS::ApiGatewayV2::Route');
    const enrollmentRouteLogicalId = Object.entries(routes).find(([, route]) =>
      route.Properties.RouteKey === 'POST /club/access/enroll'
    )?.[0];
    const loginRouteLogicalId = Object.entries(routes).find(([, route]) =>
      route.Properties.RouteKey === 'POST /club/access/login'
    )?.[0];
    expect(enrollmentRouteLogicalId).toBeDefined();
    expect(loginRouteLogicalId).toBeDefined();
    expect(stage.DependsOn).toEqual(expect.arrayContaining([
      enrollmentRouteLogicalId,
      loginRouteLogicalId
    ]));
    expect(template.findResources('AWS::ApiGatewayV2::Authorizer')).toHaveProperty(
      Object.keys(template.findResources('AWS::ApiGatewayV2::Authorizer'))[0]
    );
  });

  it('creates a zero-cache member authorizer and permissionless protected probe', () => {
    const accessLogicalId = template.findOutputs('ClubAccessTableName')
      .ClubAccessTableName.Value.Ref as string;
    const clubLogicalId = template.findOutputs('ClubTableName').ClubTableName.Value.Ref as string;
    const functions = Object.values(template.findResources('AWS::Lambda::Function'));
    const authorizerFunction = functions.find((resource) =>
      resource.Properties.Description === 'Authorizes Bella Mujer Club member sessions'
    );
    const probeFunction = functions.find((resource) =>
      resource.Properties.Description ===
        'Confirms authenticated Bella Mujer Club member sessions'
    );
    const selfSummaryFunction = functions.find((resource) =>
      resource.Properties.Description === 'Reads authenticated Bella Mujer Club member self summary'
    );
    const historyFunction = functions.find((resource) =>
      resource.Properties.Description === 'Reads authenticated Bella Mujer Club member history'
    );
    const secrets = template.findResources('AWS::SecretsManager::Secret');
    const historyCursorSecretLogicalId = Object.entries(secrets).find(([, value]) =>
      value.Properties.Description === 'Bella Mujer Club member history cursor encryption key'
    )![0];
    expect(authorizerFunction).toBeDefined();
    expect(probeFunction).toBeDefined();
    expect(selfSummaryFunction).toBeDefined();
    expect(historyFunction).toBeDefined();
    expect(authorizerFunction!.Properties.Environment.Variables).toEqual({
      CLUB_ACCESS_TABLE_NAME: { Ref: accessLogicalId }
    });
    expect(probeFunction!.Properties.Environment).toBeUndefined();
    expect(selfSummaryFunction!.Properties.Environment.Variables).toEqual({
      CLUB_TABLE_NAME: { Ref: clubLogicalId }
    });
    expect(historyFunction!.Properties.Environment.Variables).toEqual({
      CLUB_TABLE_NAME: { Ref: clubLogicalId },
      CLUB_HISTORY_CURSOR_SECRET_ARN: { Ref: expect.any(String) },
      CLUB_HISTORY_CURSOR_VERSION: 'v1'
    });

    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const statementsFor = (lambdaFunction: NonNullable<typeof authorizerFunction>) => {
      const role = lambdaFunction.Properties.Role['Fn::GetAtt'][0];
      return policies.flatMap((policy) => policy.Properties.Roles.some(
        (candidate: { Ref?: string }) => candidate.Ref === role
      ) ? policy.Properties.PolicyDocument.Statement : []);
    };
    const authorizerStatements = statementsFor(authorizerFunction!);
    expect(authorizerStatements).toEqual([{
      Action: 'dynamodb:GetItem',
      Effect: 'Allow',
      Resource: [{ 'Fn::GetAtt': [accessLogicalId, 'Arn'] }]
    }]);
    const probeStatements = statementsFor(probeFunction!);
    const selfSummaryStatements = statementsFor(selfSummaryFunction!);
    const historyStatements = statementsFor(historyFunction!);
    expect(probeStatements).toEqual([]);
    expect(selfSummaryStatements).toEqual([{
      Action: 'dynamodb:GetItem',
      Effect: 'Allow',
      Resource: [{ 'Fn::GetAtt': [clubLogicalId, 'Arn'] }]
    }]);
    expect(historyStatements).toEqual([{
      Action: ['dynamodb:GetItem', 'dynamodb:Query'],
      Effect: 'Allow',
      Resource: [{ 'Fn::GetAtt': [clubLogicalId, 'Arn'] }]
    }, {
      Action: 'secretsmanager:GetSecretValue', Effect: 'Allow',
      Resource: { Ref: historyCursorSecretLogicalId }
    }]);
    const serializedHistoryStatements = JSON.stringify(historyStatements);
    expect(serializedHistoryStatements).toContain('secretsmanager:GetSecretValue');
    expect(serializedHistoryStatements).not.toContain('secretsmanager:DescribeSecret');
    for (const forbidden of [
      'secretsmanager:PutSecretValue', 'secretsmanager:UpdateSecret',
      'secretsmanager:DeleteSecret'
    ]) expect(serializedHistoryStatements).not.toContain(forbidden);
    expect(historyStatements.filter((statement) =>
      JSON.stringify(statement.Action).includes('secretsmanager:')
    )).toEqual([{
      Action: 'secretsmanager:GetSecretValue', Effect: 'Allow',
      Resource: { Ref: historyCursorSecretLogicalId }
    }]);
    const serializedAuthorizationBoundary = JSON.stringify({
      authorizerStatements,
      probeStatements,
      authorizerEnvironment: authorizerFunction!.Properties.Environment,
      probeEnvironment: probeFunction!.Properties.Environment
    });
    for (const forbidden of [
      'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
      'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:TransactWriteItems',
      'secretsmanager:', 'CLUB_PIN_PEPPER', clubLogicalId
    ]) expect(serializedAuthorizationBoundary).not.toContain(forbidden);

    const authorizers = Object.entries(template.findResources('AWS::ApiGatewayV2::Authorizer'));
    expect(authorizers).toHaveLength(2);
    const [memberAuthorizerLogicalId, memberAuthorizer] = authorizers.find(([, resource]) =>
      resource.Properties.AuthorizerType === 'REQUEST'
    )!;
    const [adminAuthorizerLogicalId, adminAuthorizer] = authorizers.find(([, resource]) =>
      resource.Properties.AuthorizerType === 'JWT'
    )!;
    expect(memberAuthorizer.Properties).toMatchObject({
      AuthorizerType: 'REQUEST',
      AuthorizerPayloadFormatVersion: '2.0',
      EnableSimpleResponses: true,
      AuthorizerResultTtlInSeconds: 0,
      IdentitySource: ['$request.header.Authorization']
    });
    expect(adminAuthorizer.Properties.AuthorizerType).toBe('JWT');

    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route'));
    const routesByKey = Object.fromEntries(
      routes.map((route) => [route.Properties.RouteKey, route.Properties])
    );
    expect(routesByKey['GET /club/access/session']).toMatchObject({
      AuthorizationType: 'CUSTOM',
      AuthorizerId: { Ref: memberAuthorizerLogicalId }
    });
    expect(routesByKey['GET /club/me']).toMatchObject({
      AuthorizationType: 'CUSTOM',
      AuthorizerId: { Ref: memberAuthorizerLogicalId }
    });
    expect(routesByKey['GET /club/me'].AuthorizationScopes).toBeUndefined();
    expect(routesByKey['GET /club/me/history']).toMatchObject({
      AuthorizationType: 'CUSTOM',
      AuthorizerId: { Ref: memberAuthorizerLogicalId }
    });
    expect(routesByKey['GET /club/me/history'].AuthorizationScopes).toBeUndefined();
    expect(routesByKey['GET /club/me/promotions']).toMatchObject({ AuthorizationType: 'CUSTOM', AuthorizerId: { Ref: memberAuthorizerLogicalId } });
    expect(routesByKey['GET /club/me/promotions'].AuthorizationScopes).toBeUndefined();
    expect(routesByKey['GET /club/me/qr']).toMatchObject({
      AuthorizationType: 'CUSTOM',
      AuthorizerId: { Ref: memberAuthorizerLogicalId }
    });
    expect(routesByKey['GET /club/me/qr'].AuthorizationScopes).toBeUndefined();
    for (const routeKey of [
      'POST /club/access/enroll', 'POST /club/access/login', 'POST /club/access/logout'
    ]) expect(routesByKey[routeKey]).toMatchObject({ AuthorizationType: 'NONE' });
    for (const routeKey of [
      'GET /admin/health', 'GET /admin/club/clients',
      'POST /admin/club/clients/{id}/access/reset'
    ]) expect(routesByKey[routeKey]).toMatchObject({
      AuthorizationType: 'JWT',
      AuthorizerId: { Ref: adminAuthorizerLogicalId }
    });
  });

  it('injects the Club table and server-controlled studio only into Club Lambdas', () => {
    const clubTableLogicalId = template.findOutputs('ClubTableName').ClubTableName.Value.Ref;
    const functions = Object.values(template.findResources('AWS::Lambda::Function'));
    const clubFunctions = functions.filter((resource) => [
      'Creates Club clients for authenticated administrators',
      'Reads Club clients for authenticated administrators',
      'Registers Club visits and loyalty for authenticated administrators',
      'Reads Club loyalty ledger for authenticated administrators',
      'Manages Club member access for authenticated administrators',
      'Reads Club promotions for authenticated administrators',
      'Mutates Club promotions for authenticated administrators'
    ].includes(resource.Properties.Description));

    expect(clubFunctions).toHaveLength(7);
    for (const lambdaFunction of clubFunctions) {
      expect(lambdaFunction.Properties.Environment.Variables).toMatchObject({
        CLUB_TABLE_NAME: { Ref: clubTableLogicalId },
        CLUB_STUDIO_ID: 'bella-mujer',
        ALLOWED_FRONTEND_ORIGINS: 'http://localhost:4200,https://diegoaranab.github.io'
      });
    }
    for (const lambdaFunction of functions.filter((resource) => !clubFunctions.includes(resource))) {
      expect(lambdaFunction.Properties.Environment?.Variables?.CLUB_STUDIO_ID).toBeUndefined();
    }
  });

  it('wires exactly one isolated read-only admin promotion Lambda behind the admin JWT', () => {
    const clubLogicalId = template.findOutputs('ClubTableName').ClubTableName.Value.Ref as string;
    const accessLogicalId = template.findOutputs('ClubAccessTableName')
      .ClubAccessTableName.Value.Ref as string;
    const giftCardsLogicalId = template.findOutputs('GiftCardsTableName')
      .GiftCardsTableName.Value.Ref as string;
    const functions = Object.values(template.findResources('AWS::Lambda::Function'));
    const adminFunctions = Object.entries(template.findResources('AWS::Lambda::Function')).filter(
      ([, value]) => value.Properties.Description ===
        'Reads Club promotions for authenticated administrators'
    );
    expect(adminFunctions).toHaveLength(1);
    const [adminFunctionLogicalId, adminFunction] = adminFunctions[0];
    expect(adminFunction.Properties.Handler).toBe('index.handler');
    expect(adminFunction.Properties.Code.S3Key).toMatch(/\.zip$/);
    expect(adminFunction.Properties.Environment.Variables).toMatchObject({
      CLUB_TABLE_NAME: { Ref: clubLogicalId },
      CLUB_STUDIO_ID: 'bella-mujer',
      ALLOWED_FRONTEND_ORIGINS: 'http://localhost:4200,https://diegoaranab.github.io'
    });
    for (const variable of [
      'CLUB_ACCESS_TABLE_NAME', 'CLUB_PIN_PEPPER_SECRET_ARN',
      'CLUB_HISTORY_CURSOR_SECRET_ARN', 'GIFT_CARDS_TABLE_NAME'
    ]) expect(adminFunction.Properties.Environment.Variables[variable]).toBeUndefined();

    const adminRole = adminFunction.Properties.Role['Fn::GetAtt'][0];
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const adminStatements = policies.flatMap((policy) => policy.Properties.Roles.some(
      (role: { Ref?: string }) => role.Ref === adminRole
    ) ? policy.Properties.PolicyDocument.Statement : []);
    const dynamodbStatements = adminStatements.filter((statement: { Action?: string | string[] }) => {
      const actions = typeof statement.Action === 'string' ? [statement.Action] : statement.Action ?? [];
      return actions.some((action) => action.startsWith('dynamodb:'));
    });
    expect(dynamodbStatements).toEqual([{
      Action: ['dynamodb:GetItem', 'dynamodb:Query'],
      Condition: {
        'ForAllValues:StringEquals': {
          'dynamodb:LeadingKeys': ['STUDIO#bella-mujer#PROMOTIONS']
        }
      },
      Effect: 'Allow',
      Resource: { 'Fn::GetAtt': [clubLogicalId, 'Arn'] }
    }]);
    const serializedStatements = JSON.stringify(adminStatements);
    expect(serializedStatements).not.toContain(accessLogicalId);
    expect(serializedStatements).not.toContain(giftCardsLogicalId);
    expect(serializedStatements).not.toContain('secretsmanager:');
    for (const forbidden of [
      'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
      'dynamodb:Scan', 'dynamodb:BatchWriteItem', 'dynamodb:TransactWriteItems'
    ]) expect(serializedStatements).not.toContain(forbidden);

    const routes = Object.fromEntries(Object.values(
      template.findResources('AWS::ApiGatewayV2::Route')
    ).map((route) => [route.Properties.RouteKey, route.Properties]));
    const adminAuthorizerLogicalId = Object.entries(
      template.findResources('AWS::ApiGatewayV2::Authorizer')
    ).find(([, resource]) => resource.Properties.AuthorizerType === 'JWT')![0];
    for (const routeKey of [
      'GET /admin/club/promotions', 'GET /admin/club/promotions/{promotionId}'
    ]) {
      expect(routes[routeKey]).toMatchObject({
        AuthorizationType: 'JWT',
        AuthorizerId: { Ref: adminAuthorizerLogicalId },
        AuthorizationScopes: ['openid']
      });
      expect(routes[routeKey].AuthorizationType).not.toBe('NONE');
      expect(routes[routeKey].AuthorizationType).not.toBe('CUSTOM');
      const integrationLogicalId = routes[routeKey].Target['Fn::Join'][1][1].Ref;
      const integration = template.findResources('AWS::ApiGatewayV2::Integration')[integrationLogicalId];
      expect(JSON.stringify(integration.Properties.IntegrationUri)).toContain(adminFunctionLogicalId);
    }
    expect(Object.keys(routes).filter((routeKey) =>
      /^(POST|PATCH|DELETE) \/admin\/club\/promotions/.test(routeKey)
    )).toEqual([]);

    const memberFunction = functions.find((value) => value.Properties.Description ===
      'Reads authenticated Bella Mujer Club member promotions')!;
    const memberRole = memberFunction.Properties.Role['Fn::GetAtt'][0];
    const memberStatements = policies.flatMap((policy) => policy.Properties.Roles.some(
      (role: { Ref?: string }) => role.Ref === memberRole
    ) ? policy.Properties.PolicyDocument.Statement : []);
    expect(memberStatements).toEqual([{
      Action: 'dynamodb:Query', Effect: 'Allow',
      Resource: { 'Fn::GetAtt': [clubLogicalId, 'Arn'] },
      Condition: { 'ForAllValues:StringEquals': {
        'dynamodb:LeadingKeys': ['STUDIO#bella-mujer#PROMOTIONS']
      } }
    }]);
  });

  it('keeps writer IAM transaction-scoped and defaults to no API exposure', () => {
    const clubLogicalId = template.findOutputs('ClubTableName').ClubTableName.Value.Ref as string;
    const accessLogicalId = template.findOutputs('ClubAccessTableName')
      .ClubAccessTableName.Value.Ref as string;
    const giftCardsLogicalId = template.findOutputs('GiftCardsTableName')
      .GiftCardsTableName.Value.Ref as string;
    const writerFunctions = Object.entries(template.findResources('AWS::Lambda::Function'))
      .filter(([, resource]) => resource.Properties.Description ===
        'Mutates Club promotions for authenticated administrators');
    expect(writerFunctions).toHaveLength(1);
    const [writerLogicalId, writer] = writerFunctions[0];
    expect(writer.Properties.Handler).toBe('index.handler');
    expect(writer.Properties.Code.S3Key).toMatch(/\.zip$/);
    expect(writer.Properties.Environment.Variables).toEqual({
      ALLOWED_FRONTEND_ORIGINS: 'http://localhost:4200,https://diegoaranab.github.io',
      CLUB_STUDIO_ID: 'bella-mujer',
      CLUB_TABLE_NAME: { Ref: clubLogicalId }
    });

    const logGroups = Object.values(template.findResources('AWS::Logs::LogGroup'))
      .filter((resource) => resource.Properties.LogGroupName ===
        '/aws/lambda/ClubInfrastructureTest-admin-club-promotion-mutations');
    expect(logGroups).toHaveLength(1);
    expect(logGroups[0]).toMatchObject({
      DeletionPolicy: 'Delete',
      Properties: { RetentionInDays: 14 }
    });

    const writerRole = writer.Properties.Role['Fn::GetAtt'][0];
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
      (policy) => policy.Properties.Roles.some(
        (role: { Ref?: string }) => role.Ref === writerRole
      ) ? policy.Properties.PolicyDocument.Statement : []
    );
    const clubStatements = statements.filter((statement: { Action?: string | string[] }) => {
      const actions = typeof statement.Action === 'string' ? [statement.Action] : statement.Action ?? [];
      return actions.some((action: string) => action.startsWith('dynamodb:'));
    });
    const effectiveClubStatements = clubStatements.flatMap((statement: {
      Action: string | string[]; Condition: unknown; Effect: string; Resource: unknown;
    }) => (typeof statement.Action === 'string' ? [statement.Action] : statement.Action).map(
      (action) => ({ ...statement, Action: action })
    ));
    expect(effectiveClubStatements).toEqual([
      {
        Action: 'dynamodb:GetItem', Effect: 'Allow',
        Resource: { 'Fn::GetAtt': [clubLogicalId, 'Arn'] },
        Condition: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [
          'STUDIO#bella-mujer#PROMOTIONS', 'STUDIO#bella-mujer#PROMOTION_IDEMPOTENCY'
        ] } }
      },
      {
        Action: 'dynamodb:PutItem', Effect: 'Allow',
        Resource: { 'Fn::GetAtt': [clubLogicalId, 'Arn'] },
        Condition: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [
            'STUDIO#bella-mujer#PROMOTIONS', 'STUDIO#bella-mujer#PROMOTION_IDEMPOTENCY',
            'STUDIO#bella-mujer#PROMOTION_AUDIT'
          ] },
          'ForAnyValue:StringEquals': { 'dynamodb:EnclosingOperation': ['TransactWriteItems'] }
        }
      },
      ...['dynamodb:UpdateItem', 'dynamodb:DeleteItem'].map((action) => ({
        Action: action, Effect: 'Allow',
        Resource: { 'Fn::GetAtt': [clubLogicalId, 'Arn'] },
        Condition: {
          'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['STUDIO#bella-mujer#PROMOTIONS'] },
          'ForAnyValue:StringEquals': { 'dynamodb:EnclosingOperation': ['TransactWriteItems'] }
        }
      }))
    ]);
    const allWriterPermissions = JSON.stringify(statements);
    for (const forbidden of [
      'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:BatchGetItem', 'dynamodb:BatchWriteItem',
      'dynamodb:ConditionCheckItem', 'dynamodb:TransactWriteItems', accessLogicalId,
      giftCardsLogicalId, 'secretsmanager:', 'cognito-idp:', 'sqs:', 'sns:', 's3:'
    ]) expect(allWriterPermissions).not.toContain(forbidden);

    const routes = Object.values(template.findResources('AWS::ApiGatewayV2::Route'));
    expect(routes).toHaveLength(23);
    expect(routes.map((route) => route.Properties.RouteKey).filter((routeKey) =>
      /^(POST|PATCH|DELETE) \/admin\/club\/promotions/.test(routeKey)
    )).toEqual([]);
    const integrations = Object.values(template.findResources('AWS::ApiGatewayV2::Integration'));
    expect(JSON.stringify(integrations)).not.toContain(writerLogicalId);
    const permissions = Object.values(template.findResources('AWS::Lambda::Permission'));
    expect(permissions.filter((permission) => JSON.stringify(permission.Properties.FunctionName)
      .includes(writerLogicalId))).toEqual([]);
  });

  it('keeps explicit disablement identical to the dormant default', { timeout: 30_000 }, () => {
    const disabled = Template.fromStack(new BellaMujerApiStack(new cdk.App({
      context: { promotionWriterRoutes: 'disabled' }
    }), 'ClubInfrastructureTest'));
    expect(disabled.toJSON()).toEqual(template.toJSON());

    // The temporary freeze denies these APIs table-wide. A new caller requires review.
    const table = template.findOutputs('ClubTableName').ClubTableName.Value.Ref;
    const clubGrants = Object.values(template.findResources('AWS::IAM::Policy'))
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((statement) => statement.Effect === 'Allow' && JSON.stringify(statement.Resource).includes(table));
    const actions = new Set(clubGrants.flatMap((statement) => [statement.Action].flat()));
    expect([...actions].sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem',
      'dynamodb:Query', 'dynamodb:UpdateItem']);
  });

  it('enables only three admin JWT writer routes and method-scoped invoke permissions', { timeout: 30_000 }, () => {
    const enabled = Template.fromStack(new BellaMujerApiStack(new cdk.App({
      context: { promotionWriterRoutes: 'enabled' }
    }), 'ClubInfrastructureTest'));
    const baseline = template.toJSON();
    const changed = enabled.toJSON();
    const addedIds = Object.keys(changed.Resources).filter((id) => !(id in baseline.Resources));
    expect({ ...changed, Resources: Object.fromEntries(Object.entries(changed.Resources).filter(
      ([id]) => id in baseline.Resources
    )) }).toEqual(baseline);

    const [adminAuthorizerId] = Object.entries(enabled.findResources('AWS::ApiGatewayV2::Authorizer'))
      .find(([, resource]) => resource.Properties.AuthorizerType === 'JWT')!;
    const [writerId] = Object.entries(enabled.findResources('AWS::Lambda::Function'))
      .find(([, resource]) => resource.Properties.Description ===
        'Mutates Club promotions for authenticated administrators')!;
    const [apiId] = Object.keys(enabled.findResources('AWS::ApiGatewayV2::Api'));
    const added = addedIds.map((id) => changed.Resources[id]);
    const routes = added.filter((resource) => resource.Type === 'AWS::ApiGatewayV2::Route');
    expect(routes.map((resource) => resource.Properties.RouteKey).sort()).toEqual([
      'DELETE /admin/club/promotions/{promotionId}',
      'PATCH /admin/club/promotions/{promotionId}',
      'POST /admin/club/promotions'
    ]);

    const integrationIds = new Set<string>();
    for (const route of routes) {
      const { RouteKey, Target } = route.Properties;
      const [method, path] = RouteKey.split(' ');
      const integrationId = Target['Fn::Join'][1][1].Ref;
      integrationIds.add(integrationId);
      expect(route.Properties).toMatchObject({ ApiId: { Ref: apiId }, AuthorizationType: 'JWT',
        AuthorizerId: { Ref: adminAuthorizerId }, AuthorizationScopes: ['openid'] });
      expect(changed.Resources[integrationId]).toMatchObject({ Type: 'AWS::ApiGatewayV2::Integration', Properties: {
        ApiId: { Ref: apiId }, IntegrationType: 'AWS_PROXY', PayloadFormatVersion: '2.0',
        IntegrationUri: { 'Fn::GetAtt': [writerId, 'Arn'] }
      } });

      const routeScope = `/*/${method}${path.replace('{promotionId}', '*')}`;
      const grants = added.filter((resource) =>
        resource.Type === 'AWS::Lambda::Permission' &&
        resource.Properties.SourceArn?.['Fn::Join']?.[1].includes(routeScope));
      expect(grants).toEqual([expect.objectContaining({ Properties: {
        Action: 'lambda:InvokeFunction', FunctionName: { 'Fn::GetAtt': [writerId, 'Arn'] },
        Principal: 'apigateway.amazonaws.com', SourceArn: { 'Fn::Join': ['', expect.arrayContaining([
          { Ref: apiId }, routeScope
        ])] }
      } })]);
    }
    expect(integrationIds.size).toBe(1);
    expect(added).toHaveLength(7);
    for (const integrationId of integrationIds) expect(addedIds).toContain(integrationId);
  });
});
