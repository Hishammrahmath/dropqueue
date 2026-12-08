// ReserveInventory is the one step where overselling could happen, so it is the
// most carefully written piece of DropQueue.
//
// It runs a DynamoDB transaction with two conditional writes that succeed or fail together:
//  1. Drops:  stock = stock - 1   ONLY IF stock > 0
//  2. Orders: status = RESERVED   ONLY IF status = PENDING
//
// Condition 1 stops overselling even when hundreds of workflows run at once: DynamoDB
// checks the condition and applies the write atomically, so stock can never go below zero.
// Condition 2 makes the step idempotent: if Step Functions retries it, the order is no
// longer PENDING, so stock is not taken twice.
package main

import (
	"context"
	"errors"
	"log"
	"os"

	"github.com/aws/aws-lambda-go/lambda"
	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
)

type Input struct {
	OrderID string `json:"orderId"`
	DropID  string `json:"dropId"`
}

type Output struct {
	Reserved bool   `json:"reserved"`
	Reason   string `json:"reason,omitempty"`
}

var (
	db          *dynamodb.Client
	dropsTable  = os.Getenv("DROPS_TABLE")
	ordersTable = os.Getenv("ORDERS_TABLE")
)

// init runs once per Lambda container, so warm invocations reuse the client.
func init() {
	cfg, err := config.LoadDefaultConfig(context.Background())
	if err != nil {
		log.Fatalf("load AWS config: %v", err)
	}
	db = dynamodb.NewFromConfig(cfg)
}

func handler(ctx context.Context, in Input) (Output, error) {
	_, err := db.TransactWriteItems(ctx, &dynamodb.TransactWriteItemsInput{
		TransactItems: []types.TransactWriteItem{
			{Update: &types.Update{
				TableName:                 aws.String(dropsTable),
				Key:                       map[string]types.AttributeValue{"dropId": &types.AttributeValueMemberS{Value: in.DropID}},
				UpdateExpression:          aws.String("SET stock = stock - :one"),
				ConditionExpression:       aws.String("stock > :zero"),
				ExpressionAttributeValues: map[string]types.AttributeValue{":one": num("1"), ":zero": num("0")},
			}},
			{Update: &types.Update{
				TableName:                 aws.String(ordersTable),
				Key:                       map[string]types.AttributeValue{"orderId": &types.AttributeValueMemberS{Value: in.OrderID}},
				UpdateExpression:          aws.String("SET #s = :reserved"),
				ConditionExpression:       aws.String("#s = :pending"),
				ExpressionAttributeNames:  map[string]string{"#s": "status"},
				ExpressionAttributeValues: map[string]types.AttributeValue{":reserved": str("RESERVED"), ":pending": str("PENDING")},
			}},
		},
	})
	if err == nil {
		return Output{Reserved: true}, nil
	}

	// A failed condition is a normal business outcome, not a crash. Work out which one failed.
	var canceled *types.TransactionCanceledException
	if errors.As(err, &canceled) {
		reasons := canceled.CancellationReasons
		if len(reasons) == 2 && aws.ToString(reasons[0].Code) == "ConditionalCheckFailed" {
			return Output{Reserved: false, Reason: "SOLD_OUT"}, nil
		}
		if len(reasons) == 2 && aws.ToString(reasons[1].Code) == "ConditionalCheckFailed" {
			// Order already moved past PENDING: this is a retry of a step that already worked.
			return Output{Reserved: true, Reason: "ALREADY_RESERVED"}, nil
		}
	}
	// Anything else (throttling, network): return the error so Step Functions can retry.
	return Output{}, err
}

func num(v string) types.AttributeValue { return &types.AttributeValueMemberN{Value: v} }
func str(v string) types.AttributeValue { return &types.AttributeValueMemberS{Value: v} }

func main() { lambda.Start(handler) }
