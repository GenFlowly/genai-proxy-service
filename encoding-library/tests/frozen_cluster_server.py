"""A gRPC server that answers a Milvus client's connection and that it has
no collection, for a test to stop in the middle. Prints its port."""
from concurrent import futures

import grpc
from pymilvus.grpc_gen import common_pb2, milvus_pb2

STATUS = common_pb2.Status()
ANSWERS = {
    "Connect": milvus_pb2.ConnectResponse(status=STATUS, identifier=1),
    "GetVersion": milvus_pb2.GetVersionResponse(status=STATUS, version="v2.6.0"),
    "DescribeCollection": milvus_pb2.DescribeCollectionResponse(
        status=common_pb2.Status(error_code=common_pb2.CollectionNotExists)),
    "ShowCollections": milvus_pb2.ShowCollectionsResponse(status=STATUS),
}


class Handler(grpc.GenericRpcHandler):
    def service(self, details):
        answer = ANSWERS.get(details.method.rsplit("/", 1)[1])
        if answer is None:
            return None
        return grpc.unary_unary_rpc_method_handler(lambda request, context: answer.SerializeToString())


if __name__ == "__main__":
    server = grpc.server(futures.ThreadPoolExecutor(4))
    server.add_generic_rpc_handlers((Handler(),))
    print(server.add_insecure_port("127.0.0.1:0"), flush=True)
    server.start()
    server.wait_for_termination()
